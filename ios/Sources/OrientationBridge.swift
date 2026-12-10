import UIKit
import WebKit

/// 网页设置页「允许横屏」经此桥下发：`portrait` = 锁竖屏（默认，高律师定），`auto` = 跟随系统。
/// Info.plist 仍声明竖屏＋左右横屏三种方向（否则系统一开始就不给转），运行时锁不锁
/// 由 `AppDelegate.supportedInterfaceOrientationsFor` 按这里的开关决定。
final class OrientationBridge: NSObject, WKScriptMessageHandler {
    static let shared = OrientationBridge()
    static let messageName = "arecoOrientation"

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.messageName, let raw = message.body as? String else { return }
        OrientationControl.allowLandscape = raw == "auto"
        OrientationControl.enforceCurrentOrientation()
    }
}

enum OrientationControl {
    /// 默认 false：设置页开关关着时手机端始终竖屏
    static var allowLandscape = false

    static var mask: UIInterfaceOrientationMask {
        allowLandscape ? .allButUpsideDown : .portrait
    }

    /// 开关值变化后立刻把当前窗口的方向纠回来（从横屏关掉开关时不能等下一次转手机）
    static func enforceCurrentOrientation() {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first else { return }
        if #available(iOS 16.0, *) {
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) { _ in
                // 系统拒绝（如外接键盘/多任务限制）时保持现状，不回滚开关
            }
            scene.windows.first?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
        } else if !allowLandscape {
            // iOS 15 没有 requestGeometryUpdate：KVC 强制转回竖屏（自用签名，不走商店审核）
            UIDevice.current.setValue(UIInterfaceOrientation.portrait.rawValue, forKey: "orientation")
            UIViewController.attemptRotationToDeviceOrientation()
        }
    }
}
