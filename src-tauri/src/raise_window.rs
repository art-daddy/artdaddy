// A second launch brings the running app's window back (art-daddy/backlog#436). Asking for focus is not enough: on
// Windows it does nothing to a minimized or hidden window, so the window is restored and shown first.
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};

/// What raising asks of a window, so a test can stand in one that answers as Windows does.
trait Raisable {
  fn unminimize(&self) -> tauri::Result<()>;
  fn show(&self) -> tauri::Result<()>;
  fn set_focus(&self) -> tauri::Result<()>;
}

impl<R: Runtime> Raisable for WebviewWindow<R> {
  fn unminimize(&self) -> tauri::Result<()> {
    WebviewWindow::unminimize(self)
  }
  fn show(&self) -> tauri::Result<()> {
    WebviewWindow::show(self)
  }
  fn set_focus(&self) -> tauri::Result<()> {
    WebviewWindow::set_focus(self)
  }
}

/// Out of the taskbar or out of hiding, then to the front. Each step is asked even if the one before it failed.
/// Focus on Linux is not verified: tao only queues the restore and the show there, and drops a focus asked while the
/// window still counts as minimized or hidden.
fn raise(window: &impl Raisable) {
  let warn = |step: &str, done: tauri::Result<()>| {
    if let Err(error) = done {
      log::warn!("could not {step} the window: {error}");
    }
  };
  warn("restore", window.unminimize());
  warn("show", window.show());
  warn("focus", window.set_focus());
}

pub fn raise_main<R: Runtime>(app: &AppHandle<R>) {
  if let Some(window) = app.get_webview_window("main") {
    raise(&window);
  }
}

/// macOS starts no second process: a Dock click, a sign-in link and an opened file arrive as events of this one.
#[cfg(target_os = "macos")]
pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
  tauri::plugin::Builder::new("raise-window")
    .on_event(|app, event| {
      if matches!(event, tauri::RunEvent::Reopen { .. } | tauri::RunEvent::Opened { .. }) {
        raise_main(app);
      }
    })
    .build()
}

#[cfg(test)]
mod tests {
  use super::{raise, Raisable};
  use std::cell::Cell;

  /// As on Windows: a focus asked of a minimized or hidden window does nothing.
  #[derive(Default)]
  struct Window {
    minimized: Cell<bool>,
    hidden: Cell<bool>,
    focused: Cell<bool>,
    restore_fails: bool,
  }

  impl Raisable for Window {
    fn unminimize(&self) -> tauri::Result<()> {
      if self.restore_fails {
        return Err(tauri::Error::WindowNotFound);
      }
      self.minimized.set(false);
      Ok(())
    }
    fn show(&self) -> tauri::Result<()> {
      self.hidden.set(false);
      Ok(())
    }
    fn set_focus(&self) -> tauri::Result<()> {
      if !self.minimized.get() && !self.hidden.get() {
        self.focused.set(true);
      }
      Ok(())
    }
  }

  #[test]
  fn a_minimized_window_comes_back_and_takes_focus() {
    let window = Window { minimized: Cell::new(true), ..Window::default() };
    raise(&window);
    assert!(!window.minimized.get() && window.focused.get());
  }

  #[test]
  fn a_hidden_window_is_shown_and_takes_focus() {
    let window = Window { hidden: Cell::new(true), ..Window::default() };
    raise(&window);
    assert!(!window.hidden.get() && window.focused.get());
  }

  #[test]
  fn a_step_that_fails_does_not_stop_the_others() {
    let window = Window { hidden: Cell::new(true), restore_fails: true, ..Window::default() };
    raise(&window);
    assert!(!window.hidden.get() && window.focused.get());
  }
}
