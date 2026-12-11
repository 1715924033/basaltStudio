//! 托盘与「关窗 = 隐藏」:
//! - 主窗 × → CloseRequested 拦截 → hide()(窗口消失、任务栏按钮消失;进程活着,悬浮窗 pill 继续挂);
//! - 托盘:左键单击/双击把主窗捞回;右键菜单「打开主窗 / 退出 Basalt Studio」;
//! - 退出 = `app.exit(0)`,是杀进程的唯一入口(service 拉起的引擎树独立,不跟着死)。
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{App, Manager, WindowEvent, Wry};

pub fn install(app: &App) -> tauri::Result<()> {
    // 主窗 ×:拦下,隐藏(不销毁也不最小化;任务栏按钮随隐藏消失)。
    // 悬浮窗是另一个窗,主窗关了它还在。捞回 = 托盘左键/双击 或 再启动一次。
    if let Some(win) = app.get_webview_window("main") {
        let w = win.clone();
        win.on_window_event(move |ev| {
            if let WindowEvent::CloseRequested { api, .. } = ev {
                api.prevent_close();
                let _ = w.hide();
            }
        });
    }

    let open = MenuItem::with_id(app, "open", "打开主窗", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Basalt Studio", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;

    let handle = app.handle().clone();
    let mut builder = TrayIconBuilder::new()
        .tooltip("Basalt Studio")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => restore(app),
            "quit" => app.exit(0),
            _ => {}
        })
        // 托盘事件闭包首参是 &TrayIcon(没有 .app()),App 句柄从外面捕获。
        .on_tray_icon_event(move |_tray, event| {
            // 左键单击/双击回窗;右键留给系统弹菜单,不抢。
            let hit = match event {
                TrayIconEvent::DoubleClick { .. } => true,
                TrayIconEvent::Click { button, .. } => button == MouseButton::Left,
                _ => false,
            };
            if hit {
                restore(&handle);
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _tray = builder.build(app)?;
    Ok(())
}

/// 主窗捞回:还原 + 显示 + 抢焦点。App 与 AppHandle 都走 Manager。
fn restore<M: Manager<Wry>>(app: &M) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}