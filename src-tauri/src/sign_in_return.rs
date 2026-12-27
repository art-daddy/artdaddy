//! Where the browser brings a sign-in back to: a port of the app's own on this computer (RFC 8252, section 7.3).
//!
//! The app's link was the only way back. The browser asks "Open ArtDaddy?" before it follows one, a question that is slow
//! and easily missed, and Windows and Linux then start a second copy of the app just to pass the link on. Now the app waits
//! at 127.0.0.1 while a sign-in is open and names the port in the sign-in page's address (`return_port`); the page goes
//! there. The link stays: for a page that was given no port, and behind the page's own "Open ArtDaddy" button.
//!
//! This is a doorman, not the judge. What it lets in is handed over as the very link the page would have opened, to the
//! same place (src/api/desktopAuth.ts), which decides as it always has: the newest press's state, once, within its time,
//! and a code that is worth nothing without the key this app never sent anywhere. The doorman's own rules:
//! - Only this computer can knock, and only while a sign-in is open: ten minutes at most, and the return closes the door.
//! - Only the page's own request gets in: a GET addressed to 127.0.0.1 itself, with one code and the newest press's state,
//!   192 random bits.
//! - A wrong state costs nothing. It neither closes the door nor ends the try, so an old tab cannot spoil a new one.
//! - Nothing a visitor sends is logged or repeated in an answer.

use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

/// The page takes this port and the ones above it, and no other (auth-broker/index.html). They are the ones no program has
/// for its own (RFC 6335), so an address someone makes up cannot send a browser to a program at a port it is known for.
const FIRST_PORT: u16 = 0xC000;
/// Ports of the range to try where the system hands out others.
const TRIES: usize = 32;
/// As long as the app itself waits for the browser (`PENDING_TTL_MS` in src/api/desktopAuth.ts).
const LIFE: Duration = Duration::from_secs(10 * 60);
/// How long a visitor may take to say what it wants, and then to take its answer.
const PATIENCE: Duration = Duration::from_secs(5);
/// Between two looks at the door while nobody knocks.
const PAUSE: Duration = Duration::from_millis(50);
/// Visitors answered at the same time. The next ones wait in the system's queue.
const VISITORS: usize = 16;
/// Room for a request without its body. Far more than the page's own needs: a browser adds the cookies of every other
/// program on this computer that serves a page at 127.0.0.1, whatever its port.
const MAX_HEAD: usize = 64 * 1024;

/// The browser stays on the page it has, which already says that the person is signed in.
const COME_IN: &str = "HTTP/1.1 204 No Content\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
const NOT_HERE: &str = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const EARLIER_TAB: &str = r#"<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>ArtDaddy</title><style>
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #0a0a0a;
  color: #e5e5e5; font: 14px/1.5 system-ui, sans-serif; }
p { max-width: 420px; padding: 24px; text-align: center; }
</style></head>
<body><p>This tab is from an earlier sign-in, so ArtDaddy did not take it. If ArtDaddy still asks you to log in, choose
“Log in or sign up” there and finish in the tab it opens.</p></body>
</html>
"#;

type Deliver = Arc<dyn Fn(String) + Send + Sync>;
type Bind<'a> = &'a dyn Fn(u16) -> std::io::Result<TcpListener>;
type Waiting = Arc<Mutex<Option<Open>>>;

/// The sign-in that is waited for.
struct Open {
  port: u16,
  /// The newest press's state: it went out in the page's address and has to come back.
  state: String,
  /// The app's link, which what comes back is written behind.
  link: String,
  deliver: Deliver,
  until: Instant,
}

/// The app's door. It is there as long as the app runs, and open only while a sign-in is.
pub struct Door {
  waiting: Waiting,
  life: Duration,
  patience: Duration,
}

impl Default for Door {
  fn default() -> Self {
    Self::lasting(LIFE, PATIENCE)
  }
}

impl Door {
  fn lasting(life: Duration, patience: Duration) -> Self {
    Self { waiting: Waiting::default(), life, patience }
  }

  /// Opens the door for a press of "Log in". `page` is the sign-in page's address with that press's state in it, and what
  /// this returns is the address to open: `page` with the port on it. `deliver` gets the sign-in that comes back, written as
  /// the `link` the page would have opened. An address with no state to wait for, or a computer with no port to spare, gets
  /// `page` back as it is, and the page uses the link.
  pub fn address_for(&self, page: &str, link: String, deliver: impl Fn(String) + Send + Sync + 'static) -> String {
    self.open(page, link, Arc::new(deliver), &|port| TcpListener::bind((Ipv4Addr::LOCALHOST, port)))
  }

  /// Nobody is waited for any more: the page could not be opened.
  pub fn close(&self) {
    *lock(&self.waiting) = None;
  }

  /// A sign-in came back as the app's link. When it is the one that is waited for, the door closes; any other link changes
  /// nothing.
  pub fn came_by_link(&self, came: &str) {
    let mut waiting = lock(&self.waiting);
    let ours = waiting.as_ref().is_some_and(|open| {
      let query = came.strip_prefix(open.link.as_str()).and_then(|rest| rest.strip_prefix('?'));
      query.and_then(state_in) == Some(open.state.as_str())
    });
    if ours {
      *waiting = None;
    }
  }

  fn open(&self, page: &str, link: String, deliver: Deliver, bind: Bind) -> String {
    // Held to the end, so the thread that answers never sees a door between two presses.
    let mut waiting = lock(&self.waiting);
    // Whatever becomes of this press, the one before it is not waited for any more. Its port still serves.
    let port = waiting.take().filter(|open| Instant::now() < open.until).map(|open| open.port);
    let Some(state) = state_of(page) else { return page.to_string() };
    let Some(port) = port.or_else(|| self.listen(bind)) else {
      log::warn!("[sign-in] no port for the browser to come back to, so it uses the app's link");
      return page.to_string();
    };
    *waiting = Some(Open { port, state, link, deliver, until: Instant::now() + self.life });
    log::info!("[sign-in] waiting for the browser on 127.0.0.1:{port}");
    format!("{page}&return_port={port}")
  }

  /// Starts answering on a port and says which. The thread is the listener's only owner and closes it by ending.
  fn listen(&self, bind: Bind) -> Option<u16> {
    let (listener, port) = listener_in_range(bind)?;
    let (waiting, patience) = (self.waiting.clone(), self.patience);
    let answering = move || serve(&listener, port, patience, &waiting);
    thread::Builder::new().name("sign-in-return".to_string()).spawn(answering).ok()?;
    Some(port)
  }
}

fn lock(waiting: &Waiting) -> MutexGuard<'_, Option<Open>> {
  waiting.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The state this press sent out, read from the page's address; None for an address the app would not have written.
fn state_of(page: &str) -> Option<String> {
  let (_, query) = page.split_once('?').filter(|_| !page.contains('#'))?;
  let named = |name: &str| -> Vec<&str> { query.split('&').filter_map(|pair| pair.strip_prefix(name)).collect() };
  let [state] = named("state=")[..] else { return None };
  let ours = (16..=128).contains(&state.len())
    && state.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    && named("return_port=").is_empty();
  ours.then(|| state.to_string())
}

/// A free port the page will take, with its listener. The system is asked first. Linux hands out lower ones, so then ports
/// of the range are tried.
fn listener_in_range(bind: Bind) -> Option<(TcpListener, u16)> {
  let ask = |port: u16| -> Option<(TcpListener, u16)> {
    let listener = bind(port).ok()?;
    let port = listener.local_addr().ok()?.port();
    (port >= FIRST_PORT && listener.set_nonblocking(true).is_ok()).then_some((listener, port))
  };
  ask(0).or_else(|| (0..TRIES).find_map(|_| ask(any_port())))
}

/// A port of the range, picked at random. Which one is no secret (the state is); it only has to be free.
fn any_port() -> u16 {
  use std::hash::{BuildHasher, Hasher};
  let random = std::collections::hash_map::RandomState::new().build_hasher().finish();
  // The range is every number with its two highest bits set.
  FIRST_PORT | random as u16
}

/// Answers the port's visitors for as long as a sign-in is waited for there.
fn serve(listener: &TcpListener, port: u16, patience: Duration, waiting: &Waiting) {
  let inside = Arc::new(());
  while waited_for(waiting, port) {
    let full = Arc::strong_count(&inside) > VISITORS;
    // An error is nobody at the door yet, or one visitor that failed: neither ends the waiting.
    let Some((stream, _)) = (!full).then(|| listener.accept().ok()).flatten() else {
      thread::sleep(PAUSE);
      continue;
    };
    let (waiting, visitor) = (waiting.clone(), inside.clone());
    let _ = thread::Builder::new().name("sign-in-visitor".to_string()).spawn(move || {
      answer(stream, port, patience, &waiting);
      drop(visitor);
    });
  }
}

/// Whether a sign-in is waited for at `port`. One whose time is up is forgotten here.
fn waited_for(waiting: &Waiting, port: u16) -> bool {
  let mut waiting = lock(waiting);
  let ours = waiting.as_ref().filter(|open| open.port == port).map(|open| open.until);
  if ours.is_some_and(|until| Instant::now() >= until) {
    *waiting = None;
    return false;
  }
  ours.is_some()
}

/// Answers one visitor, and hands the sign-in over when it is the one that is waited for.
fn answer(mut stream: TcpStream, port: u16, patience: Duration, waiting: &Waiting) {
  // On Windows and macOS a connection takes over the listener's not waiting for anything.
  if stream.set_nonblocking(false).is_err() || stream.set_write_timeout(Some(patience)).is_err() {
    return;
  }
  let Some(head) = read_head(&mut stream, patience) else { return };
  let (reply, sign_in) = {
    // Judged and closed under one lock: of two returns at the same moment, one gets in.
    let mut waiting = lock(waiting);
    let open = waiting.as_ref().filter(|open| open.port == port && Instant::now() < open.until);
    match judge(&head, port, open.map(|open| open.state.as_str())) {
      Visit::Return(query) => (
        COME_IN.to_string(),
        waiting.take().map(|open| (open.deliver, format!("{}?{query}", open.link))),
      ),
      Visit::EarlierTab => (earlier_tab(), None),
      Visit::NotOurs => (NOT_HERE.to_string(), None),
    }
  };
  let _ = stream.write_all(reply.as_bytes());
  if let Some((deliver, link)) = sign_in {
    log::info!("[sign-in] the browser came back on 127.0.0.1:{port}");
    deliver(link);
  }
}

/// A request up to the empty line that ends its head, or None when that does not come in time or is too far away. The
/// page's return has no body, so nothing after that line is read.
fn read_head(stream: &mut TcpStream, patience: Duration) -> Option<String> {
  let until = Instant::now() + patience;
  let mut head: Vec<u8> = Vec::new();
  let mut piece = [0u8; 4096];
  loop {
    let left = until.checked_duration_since(Instant::now()).filter(|left| !left.is_zero())?;
    stream.set_read_timeout(Some(left)).ok()?;
    let read = match stream.read(&mut piece) {
      Ok(0) => return None,
      Ok(read) => read,
      Err(error) if error.kind() == ErrorKind::Interrupted => continue,
      Err(_) => return None,
    };
    // The end can lie across two pieces.
    let from = head.len().saturating_sub(3);
    head.extend_from_slice(&piece[..read]);
    if head.len() > MAX_HEAD {
      return None;
    }
    if let Some(end) = head[from..].windows(4).position(|bytes| bytes == b"\r\n\r\n") {
      return Some(String::from_utf8_lossy(&head[..from + end]).into_owned());
    }
  }
}

#[derive(Debug, PartialEq)]
enum Visit<'a> {
  /// The newest press's return: what the page wrote after the `?`, letter for letter.
  Return(&'a str),
  /// A sign-in page's return, but not the one that is waited for.
  EarlierTab,
  NotOurs,
}

fn judge<'a>(head: &'a str, port: u16, expected: Option<&str>) -> Visit<'a> {
  let mut lines = head.split("\r\n");
  let query = lines
    .next()
    .and_then(|line| line.strip_prefix("GET /auth/callback?"))
    .and_then(|rest| rest.strip_suffix(" HTTP/1.1"));
  // Asked for by this very address. A web page that has given its own name this computer's address is not ours.
  let query = query.filter(|_| hosts_in(lines).is_some_and(|hosts| hosts == [format!("127.0.0.1:{port}")]));
  match query.and_then(|query| state_in(query).map(|state| (query, state))) {
    None => Visit::NotOurs,
    Some((query, state)) if expected.is_some_and(|expected| same(state, expected)) => Visit::Return(query),
    Some(_) => Visit::EarlierTab,
  }
}

/// What the Host lines say; None when a line is none that a browser writes, because another reader could find one more Host
/// in it.
fn hosts_in<'a>(lines: impl Iterator<Item = &'a str>) -> Option<Vec<&'a str>> {
  let mut hosts = Vec::new();
  for line in lines {
    let (name, value) = line.split_once(':')?;
    // RFC 9110, 5.1 and 5.5: what a name is made of, and the three characters that no value has.
    let plain = |b: u8| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b);
    if name.is_empty() || !name.bytes().all(plain) || value.contains(['\r', '\n', '\0']) {
      return None;
    }
    if name.eq_ignore_ascii_case("host") {
      hosts.push(value.trim_matches([' ', '\t']));
    }
  }
  Some(hosts)
}

/// The state in a return's query; None unless the query is one the page could have written, with exactly one code and one
/// state. A name is never percent-encoded there: the app would read `st%61te` as a second state.
fn state_in(query: &str) -> Option<&str> {
  let (mut code, mut state) = (None, None);
  for pair in query.split('&') {
    let (name, value) = pair.split_once('=')?;
    let plain_name = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b));
    // Every character JavaScript's encodeURIComponent can write.
    let encoded = value.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.!~*'()%".contains(&b));
    if !plain_name || !encoded {
      return None;
    }
    let slot = match name {
      "code" => &mut code,
      "state" => &mut state,
      _ => continue,
    };
    if value.is_empty() || slot.replace(value).is_some() {
      return None;
    }
  }
  code.and(state)
}

/// Compared to the end whatever differs, so the time it takes says nothing about how much of a guess is right.
fn same(a: &str, b: &str) -> bool {
  a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0, |differs, (x, y)| differs | (x ^ y)) == 0
}

fn earlier_tab() -> String {
  format!(
    "HTTP/1.1 403 Forbidden\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\n\
     X-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\n\
     Connection: close\r\n\r\n{EARLIER_TAB}",
    EARLIER_TAB.len()
  )
}

#[cfg(test)]
mod tests {
  use super::*;
  use std::net::SocketAddr;
  use std::sync::atomic::{AtomicU32, Ordering};

  const LINK: &str = "artdaddy://auth/callback";
  const LONG: Duration = Duration::from_secs(60);

  /// The app: its door, and every sign-in that was handed over through it. What a test goes by is what was handed over, not
  /// whether a port still answers: one that this app has closed can be another test's the next moment.
  struct App {
    door: Door,
    handed_over: Arc<Mutex<Vec<String>>>,
  }

  impl App {
    fn new() -> Self {
      Self::with(LONG, PATIENCE)
    }

    fn with(life: Duration, patience: Duration) -> Self {
      Self { door: Door::lasting(life, patience), handed_over: Arc::default() }
    }

    /// "Log in" is pressed: the port that the page is told.
    fn press(&self, state: &str) -> u16 {
      let handed_over = self.handed_over.clone();
      let address = self
        .door
        .address_for(&page_with(state), LINK.to_string(), move |link| handed_over.lock().unwrap().push(link));
      let (page, port) = address.split_once("&return_port=").expect("the page is told a port");
      assert_eq!(page, page_with(state), "the rest of the page's address stays as it was");
      port.parse().expect("a number")
    }

    fn handed_over(&self) -> Vec<String> {
      self.handed_over.lock().unwrap().clone()
    }
  }

  /// The page's address as src/api/desktopAuth.ts writes it.
  fn page_with(state: &str) -> String {
    format!("https://artdaddy.app/auth?code_challenge=tHe-chAll_enge&code_challenge_method=S256&state={state}&attempt=aB3_-xYz0129")
  }

  /// A state of its own for every press of every test, as in the app.
  fn a_state() -> String {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    format!("state_of-press-{:017}", NEXT.fetch_add(1, Ordering::Relaxed))
  }

  /// What the browser sends when the page brings a sign-in back.
  fn request(port: u16, query: &str) -> String {
    format!("GET /auth/callback?{query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\n\r\n")
  }

  fn visitor(port: u16) -> Option<TcpStream> {
    let stream = TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, port)), Duration::from_secs(2)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    Some(stream)
  }

  /// Sends `bytes` and reads the answer to its end, which comes after a sign-in was handed over. Empty when there is none.
  fn send(port: u16, bytes: &[u8]) -> String {
    let Some(mut stream) = visitor(port) else { return String::new() };
    let _ = stream.write_all(bytes);
    let mut answer = Vec::new();
    let _ = stream.read_to_end(&mut answer);
    String::from_utf8_lossy(&answer).into_owned()
  }

  fn come_back(port: u16, code: &str, state: &str) -> String {
    send(port, request(port, &format!("code={code}&state={state}&attempt=aB3_-xYz0129")).as_bytes())
  }

  fn assert_gets_in(app: &App, port: u16, state: &str) {
    let before = app.handed_over().len();
    let answer = come_back(port, "the-right-code", state);
    assert!(answer.starts_with("HTTP/1.1 204 "), "the right return was answered {answer:?}");
    let handed_over = app.handed_over();
    assert_eq!(handed_over.len(), before + 1);
    assert_eq!(handed_over[before], format!("{LINK}?code=the-right-code&state={state}&attempt=aB3_-xYz0129"));
  }

  // ---- Who does not get in ----

  #[test]
  fn a_return_with_another_state_is_refused_and_spoils_nothing() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    for other in [a_state(), state.to_uppercase(), format!("{state}0"), state[..state.len() - 1].to_string()] {
      let answer = come_back(port, "a-strangers-code", &other);
      assert!(answer.starts_with("HTTP/1.1 403 "), "{other}: {answer:?}");
      assert!(!answer.contains("a-strangers-code") && !answer.contains(&other), "repeats what it was sent: {answer}");
      assert_eq!(app.handed_over(), [""; 0], "{other} got in");
    }
    assert_gets_in(&app, port, &state);
  }

  #[test]
  fn a_sign_in_gets_in_once_however_often_it_comes() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    let together = std::sync::Barrier::new(8);
    let answers: Vec<String> = thread::scope(|scope| {
      let visit = || {
        together.wait();
        come_back(port, "the-right-code", &state)
      };
      let visits: Vec<_> = (0..8).map(|_| scope.spawn(visit)).collect();
      visits.into_iter().map(|visit| visit.join().unwrap()).collect()
    });
    let let_in = answers.iter().filter(|answer| answer.starts_with("HTTP/1.1 204 ")).count();
    assert_eq!(let_in, 1, "{answers:?}");
    come_back(port, "the-right-code", &state);
    assert_eq!(app.handed_over().len(), 1);
  }

  #[test]
  fn a_return_that_comes_too_late_does_not_get_in() {
    let mut app = App::with(Duration::from_secs(1), PATIENCE);
    let state = a_state();
    let port = app.press(&state);
    // One that starts in time and is not done until later, and one that comes later.
    let started_in_time = request(port, &format!("code=the-right-code&state={state}"));
    let (start, rest) = started_in_time.split_at(20);
    let mut slow = visitor(port).expect("the door is open");
    slow.write_all(start.as_bytes()).unwrap();
    thread::sleep(Duration::from_millis(1500));
    let _ = slow.write_all(rest.as_bytes());
    let _ = slow.read_to_end(&mut Vec::new());
    come_back(port, "the-right-code", &state);
    assert_eq!(app.handed_over(), [""; 0]);
    assert!(lock(&app.door.waiting).is_none(), "still waits");
    // The next press opens it again.
    app.door.life = LONG;
    let next = a_state();
    assert_gets_in(&app, app.press(&next), &next);
  }

  #[test]
  fn a_press_whose_page_did_not_open_lets_nothing_in() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    app.door.close();
    come_back(port, "the-right-code", &state);
    assert_eq!(app.handed_over(), [""; 0]);
  }

  #[test]
  fn a_sign_in_that_came_as_the_link_is_not_waited_for_at_the_door() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    // Another press's link and another kind of link change nothing.
    app.door.came_by_link(&format!("{LINK}?code=a-code&state={}", a_state()));
    app.door.came_by_link(&format!("artdaddy://billing/return?code=a-code&state={state}"));
    assert_gets_in(&app, port, &state);
    let next = a_state();
    let port = app.press(&next);
    app.door.came_by_link(&format!("{LINK}?code=the-right-code&state={next}&attempt=aB3_-xYz0129"));
    come_back(port, "the-right-code", &next);
    assert_eq!(app.handed_over().len(), 1);
  }

  #[test]
  fn only_the_newest_press_is_waited_for() {
    let app = App::new();
    let (first, second) = (a_state(), a_state());
    let port = app.press(&first);
    assert_eq!(app.press(&second), port, "one door, however often it is pressed");
    let answer = come_back(port, "the-first-tabs-code", &first);
    assert!(answer.starts_with("HTTP/1.1 403 "), "{answer:?}");
    assert_eq!(app.handed_over(), [""; 0]);
    assert_gets_in(&app, port, &second);
    // Signed out and in again: a press after a sign-in that is done.
    let third = a_state();
    assert_gets_in(&app, app.press(&third), &third);
  }

  #[test]
  fn nothing_but_the_pages_own_request_gets_in() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    let query = format!("code=c&state={state}");
    let own = request(port, &query);
    let host = format!("Host: 127.0.0.1:{port}");
    let others = [
      own.replace("GET ", "POST "),
      own.replace("GET ", "HEAD "),
      own.replace("GET ", "get "),
      own.replace("/auth/callback?", "/?"),
      own.replace("/auth/callback?", "/auth/callback/?"),
      own.replace("/auth/callback?", "//auth/callback?"),
      own.replace("/auth/callback?", &format!("http://127.0.0.1:{port}/auth/callback?")),
      own.replace(" HTTP/1.1\r\n", " HTTP/1.0\r\n"),
      own.replace(" HTTP/1.1\r\n", "\r\n"),
      // Asked for by a name, by no name or by two.
      own.replace(&host, "Accept-Language: en"),
      own.replace(&host, &format!("Host: localhost:{port}")),
      own.replace(&host, &format!("Host: example.com:{port}")),
      own.replace(&host, "Host: 127.0.0.1"),
      own.replace(&host, &format!("{host}\r\n{host}")),
      own.replace(&host, &format!("{host}\r\nHost: example.com")),
      // Not exactly one code and one state.
      request(port, ""),
      request(port, "code=c"),
      request(port, &format!("state={state}")),
      request(port, &format!("code=&state={state}")),
      request(port, &format!("code=c&code=d&state={state}")),
      request(port, &format!("{query}&state={state}")),
      request(port, &format!("{query}&state=other")),
      request(port, &format!("code=c&state=other&state={state}")),
      // A second one that the app would read and a careless look would not.
      request(port, &format!("{query}&st%61te=other")),
      request(port, &format!("c%6Fde=other&{query}")),
      // Nothing the page writes.
      request(port, &format!("{query}#here")),
      request(port, &format!("{query}&")),
      request(port, &format!("{query}&=x")),
      request(port, &format!("{query}&attempt")),
      request(port, &format!("{query}&attempt=<b>")),
      request(port, &format!("{query}&attempt=a+b")),
      request(port, &format!("{query}&attempt=a b")),
      request(port, &format!("{query}&attempt=\u{e9}")),
    ];
    for other in &others {
      let answer = send(port, other.as_bytes());
      assert!(!answer.starts_with("HTTP/1.1 204 "), "{other:?} was answered {answer:?}");
      assert_eq!(app.handed_over(), [""; 0], "{other:?} got in");
    }
    assert_gets_in(&app, port, &state);
  }

  #[test]
  fn of_presses_at_the_same_moment_one_is_waited_for() {
    let app = App::new();
    let states: Vec<String> = (0..8).map(|_| a_state()).collect();
    let together = std::sync::Barrier::new(states.len());
    let ports: Vec<u16> = thread::scope(|scope| {
      let press = |state: &String| {
        together.wait();
        app.press(state)
      };
      let presses: Vec<_> = states.iter().map(|state| scope.spawn(move || press(state))).collect();
      presses.into_iter().map(|press| press.join().unwrap()).collect()
    });
    assert!(ports.iter().all(|port| *port == ports[0]), "one door, however often it is pressed: {ports:?}");
    let answers: Vec<String> = states.iter().map(|state| come_back(ports[0], "a-code", state)).collect();
    assert_eq!(answers.iter().filter(|answer| answer.starts_with("HTTP/1.1 204 ")).count(), 1, "{answers:?}");
    assert_eq!(app.handed_over().len(), 1);
  }

  #[test]
  fn another_program_cannot_have_the_doors_port() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_err());
    assert_gets_in(&app, port, &state);
  }

  #[test]
  fn the_door_is_open_as_long_as_the_app_waits_for_the_browser() {
    assert!(include_str!("../../src/api/desktopAuth.ts").contains("const PENDING_TTL_MS = 10 * 60 * 1000;"));
    assert_eq!(LIFE, Duration::from_secs(10 * 60));
  }

  // ---- Who keeps nobody else out ----

  #[test]
  fn a_request_that_does_not_end_is_let_go() {
    let app = App::with(LONG, Duration::from_millis(500));
    let state = a_state();
    let port = app.press(&state);
    let whole = request(port, &format!("code=c&state={state}"));
    let unfinished = whole.trim_end();
    assert_eq!(send(port, unfinished.as_bytes()), "");
    let too_long = format!("{unfinished}\r\nCookie: {}\r\n\r\n", "c".repeat(MAX_HEAD));
    assert_eq!(send(port, too_long.as_bytes()), "");
    // One that says nothing, and one that is gone again.
    assert_eq!(send(port, b""), "");
    drop(visitor(port));
    // One that always has a little more to say is let go as well: writing to it fails once it is.
    let mut talker = visitor(port).expect("the door is open");
    let started = Instant::now();
    while talker.write_all(b"x").is_ok() {
      assert!(started.elapsed() < Duration::from_secs(15), "still listened to");
      thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(app.handed_over(), [""; 0]);
    assert_gets_in(&app, port, &state);
  }

  #[test]
  fn visitors_who_say_nothing_keep_nobody_out() {
    let app = App::with(LONG, Duration::from_millis(500));
    let state = a_state();
    let port = app.press(&state);
    let silent: Vec<TcpStream> = (0..3 * VISITORS).filter_map(|_| visitor(port)).collect();
    assert_eq!(silent.len(), 3 * VISITORS);
    assert_gets_in(&app, port, &state);
  }

  #[test]
  fn the_cookies_of_other_programs_at_this_address_keep_nobody_out() {
    let app = App::new();
    let state = a_state();
    let port = app.press(&state);
    let mut bytes = request(port, &format!("code=c&state={state}")).trim_end().as_bytes().to_vec();
    bytes.extend_from_slice(b"\r\nCookie: name=\xff\xfe");
    bytes.extend_from_slice(&[b'c'; 60_000]);
    bytes.extend_from_slice(b"\r\n\r\n");
    assert!(send(port, &bytes).starts_with("HTTP/1.1 204 "));
    assert_eq!(app.handed_over(), [format!("{LINK}?code=c&state={state}")]);
  }

  /// What each browser sends when a page of ours takes its tab to the door, without the first two lines. Read on
  /// Windows from headless Edge 159, Chrome 159 and Firefox 151 (after a press and without one, the same).
  const BROWSERS: [(&str, &str); 3] = [
    (
      "Edge",
      r#"
Connection: keep-alive
sec-ch-ua: "Microsoft Edge";v="159", "Not/A)Brand";v="8", "Chromium";v="159"
sec-ch-ua-mobile: ?0
sec-ch-ua-platform: "Windows"
Upgrade-Insecure-Requests: 1
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0
Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7
Sec-Fetch-Site: cross-site
Sec-Fetch-Mode: navigate
Sec-Fetch-User: ?1
Sec-Fetch-Dest: document
Accept-Encoding: gzip, deflate, br, zstd
Accept-Language: en-US,en;q=0.9
"#,
    ),
    (
      "Chrome",
      r#"
Connection: keep-alive
sec-ch-ua: "Google Chrome";v="159", "Not/A)Brand";v="8", "Chromium";v="159"
sec-ch-ua-mobile: ?0
sec-ch-ua-platform: "Windows"
Upgrade-Insecure-Requests: 1
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36
Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/jxl,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7
Sec-Fetch-Site: cross-site
Sec-Fetch-Mode: navigate
Sec-Fetch-User: ?1
Sec-Fetch-Dest: document
Accept-Encoding: gzip, deflate, br, zstd
Accept-Language: en-US,en;q=0.9
"#,
    ),
    (
      "Firefox",
      r#"
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:151.0) Gecko/20100101 Firefox/151.0
Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8
Accept-Language: en-US,en;q=0.9
Accept-Encoding: gzip, deflate, br, zstd
Connection: keep-alive
Upgrade-Insecure-Requests: 1
Sec-Fetch-Dest: document
Sec-Fetch-Mode: navigate
Sec-Fetch-Site: cross-site
Sec-Fetch-User: ?1
Priority: u=0, i
"#,
    ),
  ];

  #[test]
  fn what_a_browser_sends_gets_in() {
    for (browser, lines) in BROWSERS {
      let app = App::new();
      let state = a_state();
      let port = app.press(&state);
      let query = format!("code=c&state={state}&attempt=aB3_-xYz0129");
      let lines = lines.trim().replace('\n', "\r\n");
      let sent = format!("GET /auth/callback?{query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{lines}\r\n\r\n");
      let answer = send(port, sent.as_bytes());
      assert!(answer.starts_with("HTTP/1.1 204 "), "{browser} was answered {answer:?}");
      assert_eq!(app.handed_over(), [format!("{LINK}?{query}")], "{browser}");
    }
  }

  #[test]
  fn a_return_that_comes_in_pieces_gets_in() {
    let app = App::with(LONG, LONG);
    let state = a_state();
    let port = app.press(&state);
    let mut slow = visitor(port).expect("the door is open");
    slow.set_nodelay(true).unwrap();
    // One byte at a time, so that a piece ends at every place there is, inside the empty line at the end too.
    for byte in request(port, &format!("code=c&state={state}")).as_bytes() {
      slow.write_all(&[*byte]).unwrap();
      thread::sleep(Duration::from_millis(1));
    }
    let mut answer = String::new();
    let _ = slow.read_to_string(&mut answer);
    assert!(answer.starts_with("HTTP/1.1 204 "), "{answer:?}");
    assert_eq!(app.handed_over(), [format!("{LINK}?code=c&state={state}")]);
  }

  // ---- What the page is told ----

  #[test]
  fn the_page_is_told_a_port_it_takes_or_its_address_stays_as_it_is() {
    // The page's own range (auth-broker/index.html): 49152 to 65535.
    assert_eq!(FIRST_PORT, 49152);
    let door = Door::lasting(LONG, PATIENCE);
    let open = |page: &str, bind: Bind| door.open(page, LINK.to_string(), Arc::new(|_| ()), bind);
    let any = |port: u16| TcpListener::bind((Ipv4Addr::LOCALHOST, port));
    let low = |_: u16| (21_000..29_000).find_map(|port| any(port).ok()).ok_or(ErrorKind::AddrInUse.into());
    let none = |_: u16| Err(ErrorKind::PermissionDenied.into());

    let page = page_with(&a_state());
    // No port to be had, or none that the page takes.
    assert_eq!(open(&page, &none), page);
    assert_eq!(open(&page, &low), page);
    // A system that hands out lower ports by itself (Linux) and gives one of these when it is asked for it.
    let linux = |port: u16| if port == 0 { low(port) } else { any(port) };
    for bind in [&any as Bind, &linux] {
      let told = open(&page_with(&a_state()), bind);
      let port: u16 = told.rsplit_once("&return_port=").expect("a port").1.parse().unwrap();
      assert!((49152..=65535).contains(&port), "{port}");
      door.close();
    }
    // Other programs have most of the ports that are tried.
    let tried = std::cell::Cell::new(0);
    let crowded = |port: u16| {
      tried.set(tried.get() + 1);
      if tried.get() <= TRIES / 2 { Err(ErrorKind::AddrInUse.into()) } else { any(port) }
    };
    assert_ne!(open(&page, &crowded), page);
    assert!(tried.get() > TRIES / 2);
    door.close();

    // No state to wait for, or an address that the app does not write.
    let state = a_state();
    for page in [
      "https://artdaddy.app/auth".to_string(),
      "https://artdaddy.app/auth?code_challenge=c".to_string(),
      page_with(""),
      page_with("short"),
      page_with(&"s".repeat(129)),
      page_with(&format!("{state}%20")),
      format!("{}&state={state}", page_with(&state)),
      format!("{}#here", page_with(&state)),
      format!("{}&return_port=50000", page_with(&state)),
    ] {
      assert_eq!(open(&page, &any), page);
      assert!(lock(&door.waiting).is_none(), "waits for {page}");
    }
  }

  #[test]
  fn the_app_gets_the_link_that_the_page_would_have_opened() {
    for link in ["artdaddy://auth/callback", "artdaddy-dev://auth/callback"] {
      let door = Door::lasting(LONG, PATIENCE);
      let (sender, handed_over) = std::sync::mpsc::channel();
      let state = a_state();
      let told = door.address_for(&page_with(&state), link.to_string(), move |link| sender.send(link).unwrap());
      let port = told.rsplit_once('=').unwrap().1.parse().unwrap();
      let query = format!("code=A-b_c.d~e%2Ff%2Bg&state={state}&attempt=aB3_-xYz0129");
      assert!(send(port, request(port, &query).as_bytes()).starts_with("HTTP/1.1 204 "));
      assert_eq!(handed_over.recv().unwrap(), format!("{link}?{query}"));
    }
  }

  // ---- Both ways, with whatever comes up ----

  /// The same throws on every run (xorshift, as in build_profile.rs).
  struct Dice(u64);

  impl Dice {
    fn throw(&mut self, sides: usize) -> usize {
      self.0 ^= self.0 << 13;
      self.0 ^= self.0 >> 7;
      self.0 ^= self.0 << 17;
      (self.0 % sides as u64) as usize
    }

    fn one_of<'a>(&mut self, all: &[&'a str]) -> &'a str {
      all[self.throw(all.len())]
    }
  }

  /// The values that the app finds under a name in the link it is handed (the URL standard, as in src/api/desktopAuth.ts).
  fn as_the_app_reads(name: &str, query: &str) -> Vec<String> {
    let link = tauri::Url::parse(&format!("{LINK}?{query}")).expect("a link");
    assert_eq!(link.query(), Some(query), "a part of it is lost on the way");
    link.query_pairs().filter(|(key, _)| key == name).map(|(_, value)| value.into_owned()).collect()
  }

  #[test]
  fn whatever_is_let_in_is_one_code_and_the_right_state_to_the_app_as_well() {
    const STATE: &str = "kVx0Wm4yQ2ZpT1sHc8uJrB-n_EoLdA7i";
    let names = ["code", "state", "attempt", "Code", "st%61te", "%63ode", "state[]", "state ", "st\tate", ""];
    let signs = ["=", "=", "=", "", "=="];
    let values = [STATE, "abc", "a%20b", "", "kVx0Wm4yQ2ZpT1sHc8uJrB-n_EoLdA7j", "a+b", "%", "a#b", "a;state=b", "é"];
    let joins = ["&", "&", "&", "&", "&&", ";", "&amp;", "?"];
    let mut dice = Dice(0x9e37_79b9_7f4a_7c15);
    let mut let_in = 0;
    for _ in 0..100_000 {
      // The right return with up to three changes: a pair more, or another one in a pair's place.
      let mut pairs = vec!["code=a-code".to_string(), format!("state={STATE}")];
      for _ in 0..dice.throw(4) {
        let pair = [dice.one_of(&names), dice.one_of(&signs), dice.one_of(&values)].concat();
        if dice.throw(3) == 0 {
          let place = dice.throw(pairs.len());
          pairs[place] = pair;
        } else {
          let place = dice.throw(pairs.len() + 1);
          pairs.insert(place, pair);
        }
      }
      let mut query = pairs.remove(0);
      for pair in &pairs {
        query.push_str(dice.one_of(&joins));
        query.push_str(pair);
      }
      let head = request(50_000, &query);
      let Visit::Return(brought) = judge(head.trim_end(), 50_000, Some(STATE)) else { continue };
      let_in += 1;
      assert_eq!(brought, query, "a part of it is lost on the way");
      assert_eq!(as_the_app_reads("state", brought), [STATE], "{query:?}");
      assert!(matches!(&as_the_app_reads("code", brought)[..], [code] if !code.is_empty()), "{query:?}");
    }
    assert!(let_in > 1_000, "too few to show anything: {let_in}");
  }

  #[test]
  fn whatever_its_lines_say_a_request_gets_in_only_when_it_is_for_this_very_address() {
    const STATE: &str = "kVx0Wm4yQ2ZpT1sHc8uJrB-n_EoLdA7i";
    let ours = ["Host: 127.0.0.1:50000", "host:127.0.0.1:50000", "HOST:\t 127.0.0.1:50000 \t"];
    let others = [
      "Host:",
      "Host: localhost:50000",
      "Host: 127.0.0.1",
      "Host: 127.0.0.1:5000",
      "Host: 127.0.0.1:50001",
      "Host: 127.0.0.1:500000",
      "Host: 127.0.0.1:050000",
      "Host: 127.0.0.1.:50000",
      "Host: 127.1:50000",
      "Host: 2130706433:50000",
      "Host: [::1]:50000",
      "Host: a@127.0.0.1:50000",
      "Host: http://127.0.0.1:50000",
      "Host: 127.0.0.1:50000/",
      "Host: 127.0.0.1:50000\u{a0}",
      "Host: 127.0.0.1:50000, example.com",
      "Host: example.com",
      // No header as a browser writes it, and what another reader could take for a Host.
      "Host : 127.0.0.1:50000",
      " Host: 127.0.0.1:50000",
      "Host",
      "",
      ": 127.0.0.1:50000",
      "X-A: b\nHost: example.com",
      "X-A: b\rHost: example.com",
      "X-A: b\0",
      " example.com",
    ];
    let neither = [
      "Accept: */*",
      "Referer: https://artdaddy.app/",
      "Cookie: a=b; Host: example.com",
      "Cookie: \u{fffd}\t\u{7f}",
      "X-Forwarded-Host: example.com",
      "Hosts: example.com",
      "sec-ch-ua: \"Chromium\";v=\"1\", \"Not:A-Brand\";v=\"99\"",
      "DNT: 1",
      "X-Empty:",
    ];
    let mut dice = Dice(0x51_7cc1_b727_220a);
    let mut let_in = 0;
    for _ in 0..50_000 {
      let mut head = format!("GET /auth/callback?code=a-code&state={STATE} HTTP/1.1");
      let (mut right, mut wrong) = (0, 0);
      for _ in 0..dice.throw(7) {
        let line = match dice.throw(8) {
          0..=1 => {
            right += 1;
            dice.one_of(&ours)
          }
          2 => {
            wrong += 1;
            dice.one_of(&others)
          }
          _ => dice.one_of(&neither),
        };
        head = [&head, "\r\n", line].concat();
      }
      let got_in = matches!(judge(&head, 50_000, Some(STATE)), Visit::Return(_));
      assert_eq!(got_in, right == 1 && wrong == 0, "{head:?}");
      let_in += usize::from(got_in);
    }
    assert!((1_000..49_000).contains(&let_in), "too few on one side to show anything: {let_in}");
  }

  #[test]
  fn a_request_with_some_bytes_changed_gets_in_only_as_what_another_reader_sees() {
    const STATE: &str = "kVx0Wm4yQ2ZpT1sHc8uJrB-n_EoLdA7i";
    let right = request(50_000, &format!("code=a-code&state={STATE}&attempt=aB3_-xYz0129"));
    let pieces: [&[u8]; 24] = [
      b"\r", b"\n", b"\r\n", b" ", b"\t", b"\0", b"\xe9", b"\xff", b":", b"&", b"=", b"%", b"#", b"?", b"/", b"a", b"0", b".",
      b"\r\nHost: example.com", b"\nHost: example.com", b"Host: 127.0.0.1:50000\r\n", b"&state=x", b"&code=x", b" HTTP/1.1",
    ];
    let mut dice = Dice(0xd1b5_4a32_d192_ed03);
    let mut let_in = 0;
    for _ in 0..200_000 {
      let mut sent = right.clone().into_bytes();
      for _ in 0..1 + dice.throw(3) {
        let (at, piece) = (dice.throw(sent.len()), pieces[dice.throw(pieces.len())]);
        let gone = at + dice.throw(2);
        let put = if dice.throw(4) == 0 { &[][..] } else { piece };
        sent.splice(at..gone, put.iter().copied());
      }
      let Some(end) = sent.windows(4).position(|bytes| bytes == b"\r\n\r\n") else { continue };
      let head = String::from_utf8_lossy(&sent[..end]);
      let Visit::Return(query) = judge(&head, 50_000, Some(STATE)) else { continue };
      let_in += 1;
      // The reader that hyper has, and the link as the app reads it.
      let mut lines = [httparse::EMPTY_HEADER; 32];
      let mut other = httparse::Request::new(&mut lines);
      let read = other.parse(&sent[..end + 4]);
      assert!(matches!(read, Ok(httparse::Status::Complete(_))), "{head:?}: {read:?}");
      assert_eq!((other.method, other.version), (Some("GET"), Some(1)), "{head:?}");
      assert_eq!(other.path, Some(format!("/auth/callback?{query}").as_str()), "{head:?}");
      let hosts = other.headers.iter().filter(|line| line.name.eq_ignore_ascii_case("host"));
      let hosts: Vec<&[u8]> = hosts.map(|line| line.value.trim_ascii()).collect();
      assert_eq!(hosts, [b"127.0.0.1:50000"], "{head:?}");
      assert_eq!(as_the_app_reads("state", query), [STATE], "{head:?}");
      assert_eq!(as_the_app_reads("code", query).len(), 1, "{head:?}");
    }
    assert!(let_in > 1_000, "too few to show anything: {let_in}");
  }

  #[test]
  fn no_return_the_page_can_write_is_kept_out() {
    const STATE: &str = "kVx0Wm4yQ2ZpT1sHc8uJrB-n_EoLdA7i";
    let parts = ["a", "Z", "7", "-", "_", ".", "!", "~", "*", "'", "(", ")", "&", "=", "#", "%", "+", " ", "\"", "<", "é", "字", "\n"];
    let mut dice = Dice(0x2545_f491_4f6c_dd1d);
    for _ in 0..20_000 {
      let code: String = (0..1 + dice.throw(40)).map(|_| dice.one_of(&parts)).collect();
      let query = format!("code={}&state={STATE}&attempt=aB3_-xYz0129", encode_uri_component(&code));
      let head = request(50_000, &query);
      assert_eq!(judge(head.trim_end(), 50_000, Some(STATE)), Visit::Return(&query), "{code:?}");
    }
  }

  /// JavaScript's, which the page writes the link with.
  fn encode_uri_component(text: &str) -> String {
    text
      .bytes()
      .map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
          char::from(b).to_string()
        }
        _ => format!("%{b:02X}"),
      })
      .collect()
  }
}
