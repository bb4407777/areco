import Foundation
import UIKit
import WebKit

/// 微信自动播报的后台兜底。
///
/// WKWebView 一进后台，网页里的 5 秒轮询就停了（WebContent 进程被挂起），
/// 新消息既到不了页面、也触发不了播报——App 有后台音频权限也没用，那只保住 App 进程。
/// 所以后台这段由原生按同一接口自己轮询：取到新的 assistant 正文 → /api/tts 合成 →
/// AVAudioEngine 直接播。前台仍归网页自己轮询，原生只在后台接管。
///
/// 网页通过 arecoAudio 桥的 `{ t: "wxwatch", on, session, cursor, since, spoken }` 告知当前会话、
/// 已载条数与已念到的时间戳；每念完一条网页还会单独发 `{ t: "wxspoken", ts }`。
/// 原生念到哪儿在取到时即记账，回前台用 `window.__arecoWxSpoken(ts)` 交回网页，两边共用水位，不重念。
final class WxWatch {
    static let shared = WxWatch()

    private let host = "areco.gaochengbin.com"

    private var enabled = false
    private var session: String?
    private var cursor = 0
    /// 网页点「自动播报」的时刻（毫秒）：只念这之后到的消息，历史不碰
    private var since: Double = 0
    private var timer: Timer?
    private var polling = false
    private var speaking = false
    private var pending: [String] = []
    /// 已合成待播的音频（FIFO）：播当前句时预取后面两句，句子之间不空等
    private var ready: [Data] = []
    private var prefetching = false
    private var cookies: [HTTPCookie] = []
    /// 进后台的时刻：刚切走的一两秒不接手（那一会儿网页还在出声，接了必重）
    private var bgSince: Date = .distantPast
    /// 网页最近一次心跳：前台每轮轮询都报，6 秒内有心跳说明它在念，原生不接手
    private var lastWebAlive: Date = .distantPast
    /// 原生取到并排进播报的最大消息时间戳（毫秒）：取到即记，不等念完。
    /// 回前台时报给网页，网页据此跳过，不再重念。
    private var nativeSpokenTs: Double = 0
    /// 网页已念过的最大消息时间戳（毫秒）：网页每念完一条就回传，原生轮询据此跳过。
    /// 两边共用一个水位，谁念过谁记账，另一头不再念。
    private var webSpokenTs: Double = 0
    /// 网页此刻正在念的那一条（毫秒）：只有这一条例外放行——念到一半锁屏，网页那条没念完，
    /// 原生接着从头念，总好过没声；除它以外网页念过的一律不重念。
    private var webSpeakingTs: Double = 0

    private init() {
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleBackground),
            name: UIApplication.didEnterBackgroundNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleForeground),
            name: UIApplication.didBecomeActiveNotification,
            object: nil
        )
    }

    // MARK: - 网页同步过来的状态

    func sync(on: Bool, session: String?, cursor: Int?, since: Double?, spoken: Double?, speaking: Double?, takeover: Bool) {
        self.enabled = on
        if let session, session != self.session {
            // 换会话：水位归零，新会话按自己的时间戳重新算
            self.session = session
            nativeSpokenTs = 0
            webSpokenTs = 0
            webSpeakingTs = 0
        } else if let session {
            self.session = session
        } else if !on {
            self.session = nil
        }
        if let cursor { self.cursor = cursor }
        if let since { self.since = since }
        if let spoken { webSpokenTs = max(webSpokenTs, spoken) }
        if let speaking { webSpeakingTs = speaking }
        if takeover {
            // 网页进后台点了交接：立刻接手，不等心跳静默与两秒缓冲
            lastWebAlive = .distantPast
            bgSince = .distantPast
        }
        refreshTimer()
    }

    /// 网页每念完一条就回报时间戳；原生后台轮询据此跳过，免得锁屏后又重念一遍
    func noteWebSpoken(_ ts: Double) {
        webSpokenTs = max(webSpokenTs, ts)
        if webSpeakingTs == ts { webSpeakingTs = 0 }
    }

    /// 网页前台心跳
    func noteWebAlive() {
        lastWebAlive = Date()
    }

    /// 网页开始念某一条 / 停止（0）：只有正在念的这条不被水位挡住，念到一半锁屏能有下文
    func noteWebSpeaking(_ ts: Double) {
        webSpeakingTs = ts
    }

    // MARK: - 生命周期

    @objc private func handleBackground() {
        bgSince = Date()
        refreshTimer()
    }

    @objc private func handleForeground() {
        stopTimer()
        bgSince = .distantPast
        // 回前台把水位交给网页；报 0 也要报，网页在等这一次回报
        reportSpoken()
    }

    /// 把「后台取到哪儿」报给网页：网页回前台补载、或每次轮询前主动来问，都走这一条
    func reportSpoken() {
        AudioBridge.shared.evaluate("window.__arecoWxSpoken && window.__arecoWxSpoken(\(Int64(nativeSpokenTs)))")
    }

    private func refreshTimer() {
        let bg = UIApplication.shared.applicationState != .active
        let shouldRun = enabled
            && bg
            && session != nil
            && AudioBridge.shared.autoSpeakEnabled
            && AudioBridge.shared.backgroundAudioEnabled
        if shouldRun { startTimer() } else { stopTimer() }
    }

    private func startTimer() {
        guard timer == nil else { return }
        let t = Timer(timeInterval: 2, repeats: true) { [weak self] _ in
            self?.poll()
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
        poll()
    }
    private func stopTimer() {
        timer?.invalidate()
        timer = nil
    }

    // MARK: - 轮询

    private func poll() {
        // 已经回到前台就交给网页念：这一下正好卡在切前后台的瞬间，两边都念就重复了
        guard UIApplication.shared.applicationState != .active else { return }
        // 网页还在发心跳（6 秒内）就说明它在念：原生不接手，接了两边必重
        guard Date().timeIntervalSince(lastWebAlive) > 6 else { return }
        // 刚切后台的头两秒不接手：网页那条还在出声，接了就是同一句念两遍
        guard Date().timeIntervalSince(bgSince) > 2 else { return }
        guard !polling, let session, let url = transcriptURL(session: session, cursor: cursor) else { return }
        polling = true
        let floor = max(nativeSpokenTs, webSpokenTs)
        let speaking = webSpeakingTs
        loadCookies { [weak self] in
            guard let self else { return }
            var request = URLRequest(url: url)
            request.timeoutInterval = 15
            let cookie = self.cookieHeader()
            if !cookie.isEmpty { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
            URLSession.shared.dataTask(with: request) { data, _, _ in
                defer { DispatchQueue.main.async { self.polling = false } }
                guard let data, let page = Self.parseTranscript(data, since: self.since, floor: floor, speaking: speaking) else { return }
                DispatchQueue.main.async {
                    self.cursor = page.cursor
                    for item in page.items {
                        // 取到就记账，不等念完：中途回前台时网页才不会把这条再念一遍
                        if item.ts > 0 { self.nativeSpokenTs = max(self.nativeSpokenTs, item.ts) }
                        self.enqueueSpeech(item.text)
                    }
                    // 这一轮回来时已经回到前台了：立刻把水位补报一次，不等下一次进后台再报
                    if !page.items.isEmpty { self.reportSpoken() }
                }
            }.resume()
        }
    }

    private func transcriptURL(session: String, cursor: Int) -> URL? {
        let encoded = session.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? session
        return URL(string: "https://\(host)/api/weixin/sessions/\(encoded)/transcript?cursor=\(cursor)")
    }

    private struct Page {
        var cursor: Int
        var items: [(text: String, ts: Double)]
    }

    private static func parseTranscript(_ data: Data, since: Double, floor: Double, speaking: Double) -> Page? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let payload = root["data"] as? [String: Any] else { return nil }
        let rows = payload["messages"] as? [[String: Any]] ?? []
        let next = (payload["cursor"] as? NSNumber)?.intValue ?? 0
        var items: [(text: String, ts: Double)] = []
        for row in rows {
            let ms = messageMs(row["timestamp"])
            guard (row["role"] as? String) == "assistant" else { continue }
            // 点「自动播报」之前的旧消息不念（没带时间戳的照念，宁可多念不漏）
            if since > 0, ms > 0, ms < since { continue }
            // 网页已念过的不重复念；正在念的那一条例外（念到一半锁屏，原生接着念）
            if floor > 0, ms > 0, ms <= floor, ms != speaking { continue }
            let parts = row["parts"] as? [[String: Any]] ?? []
            let text = parts
                .filter { ($0["kind"] as? String) == "text" }
                .compactMap { ($0["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: "\n\n")
            if !text.isEmpty { items.append((text, ms)) }
        }
        return Page(cursor: next, items: items)
    }

    /// 服务端给 ISO 字符串；旧的给秒/毫秒数字，两种都吃
    private static func messageMs(_ raw: Any?) -> Double {
        if let n = raw as? NSNumber {
            let v = n.doubleValue
            return v < 1_000_000_000_000 ? v * 1000 : v
        }
        if let text = raw as? String {
            if let date = isoFractional.date(from: text) ?? isoPlain.date(from: text) {
                return date.timeIntervalSince1970 * 1000
            }
        }
        return 0
    }

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    // MARK: - 播报

    /// 串行播：一条消息的句子合成完一句播一句，避免整段等合成
    private func enqueueSpeech(_ text: String) {
        pending.append(contentsOf: Self.chunks(text))
        prefetch()
        pump()
    }

    private func pump() {
        guard !speaking, !ready.isEmpty else { return }
        speaking = true
        let audio = ready.removeFirst()
        // 一边播这句，一边把后面两句合成好：合成不再串在句与句之间
        prefetch()
        AudioBridge.shared.speakPCM(audio) {
            DispatchQueue.main.async {
                self.speaking = false
                self.pump()
            }
        }
    }

    /// 预取最多两句：ready 里始终压着 2 条，播完立刻接上
    private func prefetch() {
        guard !prefetching, ready.count < 2, !pending.isEmpty else { return }
        prefetching = true
        let sentence = pending.removeFirst()
        synthesize(sentence) { [weak self] data in
            guard let self else { return }
            DispatchQueue.main.async {
                self.prefetching = false
                if let data, !data.isEmpty { self.ready.append(data) }
                self.prefetch()
                self.pump()
            }
        }
    }

    private func synthesize(_ text: String, done: @escaping (Data?) -> Void) {
        guard let url = URL(string: "https://\(host)/api/tts") else { return done(nil) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 120
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let cookie = cookieHeader()
        if !cookie.isEmpty { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["text": text])
        URLSession.shared.dataTask(with: request) { data, _, _ in
            done(data)
        }.resume()
    }

    /// 分句口径与网页端 sentences.ts 一致：硬断句号问号分号换行，
    /// 逗号顿号只在片段够长（或首句满 10 字）时才断，首句短、开口快
    private static func chunks(_ text: String) -> [String] {
        var out: [String] = []
        var current = ""
        var emitted = false
        func flush() {
            let piece = current.trimmingCharacters(in: .whitespacesAndNewlines)
            current = ""
            guard !piece.isEmpty else { return }
            // 纯符号碎片合成不出声，并进上一句
            guard piece.rangeOfCharacter(from: .letters.union(.decimalDigits)) != nil else {
                if !out.isEmpty { out[out.count - 1] += piece }
                return
            }
            out.append(piece)
            emitted = true
        }
        for ch in text {
            current.append(ch)
            if "。！？!?；;…\n".contains(ch) {
                flush()
                continue
            }
            if "，、,".contains(ch), current.count >= 60 || (!emitted && current.count >= 10) {
                flush()
            }
        }
        flush()
        return out
    }

    // MARK: - 会话凭证

    private func loadCookies(_ then: @escaping () -> Void) {
        WKWebsiteDataStore.default().httpCookieStore.getAllCookies { list in
            self.cookies = list.filter { $0.domain.contains("gaochengbin.com") }
            then()
        }
    }

    private func cookieHeader() -> String {
        cookies.map { "\($0.name)=\($0.value)" }.joined(separator: "; ")
    }
}
