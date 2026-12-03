//! A small HTTP/1.1 client for the console's loopback server, on std alone.
//!
//! It only ever talks to this machine: an [`Origin`] is `http://127.0.0.1:PORT`,
//! `http://localhost:PORT` or `http://[::1]:PORT`, and connects to a loopback address without
//! asking a resolver. No proxy, no TLS, no redirects, no cookies. Every request closes its
//! connection; responses are read by `Content-Length`, chunked, or to the end. The event stream
//! is read the same way, incrementally ([`open_stream`]).

use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpStream};
use std::time::Duration;

/// How long a connection to the loopback console may take.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// The largest response body read (the biggest real payload, a spec set, is far below this).
pub const MAX_BODY: usize = 64 * 1024 * 1024;
const MAX_HEAD: usize = 64 * 1024;

/// Where the console answers: a loopback host and port, and the `Host` and `Origin` it expects.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Origin {
    /// `127.0.0.1:PORT`, `localhost:PORT` or `[::1]:PORT`, as sent in `Host`.
    host: String,
    port: u16,
    addrs: Vec<SocketAddr>,
}

impl Origin {
    /// Parse a console address. Only `http` on a loopback host with a port is accepted, with no
    /// path but `/` (a `#/view` fragment from the browser's address bar is ignored).
    pub fn parse(url: &str) -> Result<Origin, String> {
        let refuse = |why: &str| Err(format!("{why}: {}. Give http://127.0.0.1:PORT or http://localhost:PORT.", url.trim()));
        let trimmed = url.trim();
        let Some(rest) = trimmed.get(..7).filter(|scheme| scheme.eq_ignore_ascii_case("http://")).map(|_| &trimmed[7..]) else {
            return refuse("Only a plain http:// address on this machine can be attached to");
        };
        let rest = rest.split('#').next().unwrap_or_default();
        let (authority, path) = match rest.find('/') {
            Some(index) => (&rest[..index], &rest[index..]),
            None => (rest, ""),
        };
        if !(path.is_empty() || path == "/") {
            return refuse("Give the console's address without a path");
        }
        if authority.contains('@') {
            return refuse("An address with a user name is refused");
        }
        let authority = authority.to_ascii_lowercase();
        let (host, port) = if let Some(after) = authority.strip_prefix('[') {
            match after.split_once("]:") {
                Some((host, port)) => (format!("[{host}]"), port),
                None => return refuse("The address needs a port"),
            }
        } else {
            match authority.rsplit_once(':') {
                Some((host, port)) => (host.to_string(), port),
                None => return refuse("The address needs a port"),
            }
        };
        let Some(port) = port.parse::<u16>().ok().filter(|port| *port > 0) else {
            return refuse("The port is not a number from 1 to 65535");
        };
        let addrs = match host.as_str() {
            "127.0.0.1" => vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port)],
            "[::1]" => vec![SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)],
            "localhost" => vec![SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port), SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port)],
            _ => return refuse("Only a console on this machine (127.0.0.1, localhost or [::1]) can be attached to"),
        };
        Ok(Origin { host: format!("{host}:{port}"), port, addrs })
    }

    /// `127.0.0.1:PORT`: the `Host` header.
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// `http://127.0.0.1:PORT`: the `Origin` header, and the console's address for a browser.
    pub fn url(&self) -> String {
        format!("http://{}", self.host)
    }

    fn connect(&self, timeout: Duration) -> io::Result<TcpStream> {
        let mut last = None;
        for addr in &self.addrs {
            debug_assert!(addr.ip().is_loopback());
            match TcpStream::connect_timeout(addr, CONNECT_TIMEOUT) {
                Ok(stream) => {
                    stream.set_read_timeout(Some(timeout))?;
                    stream.set_write_timeout(Some(timeout))?;
                    stream.set_nodelay(true)?;
                    return Ok(stream);
                }
                Err(error) => last = Some(error),
            }
        }
        Err(last.unwrap_or_else(|| io::Error::other("no loopback address to connect to")))
    }
}

/// A response with its whole body.
#[derive(Clone, Debug, Default)]
pub struct Response {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Response {
    pub fn header(&self, name: &str) -> Option<&str> {
        header(&self.headers, name)
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.to_string())
}

/// A request line and headers, refusing anything that could split them.
fn head(origin: &Origin, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&[u8]>) -> io::Result<Vec<u8>> {
    if !path.starts_with('/') || path.chars().any(|c| c.is_control() || c == ' ') {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "a request path must start with / and hold no spaces or control characters"));
    }
    let mut text = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nOrigin: {origin}\r\nConnection: close\r\nAccept-Encoding: identity\r\nUser-Agent: agent-atlas-tui/{version}\r\n",
        host = origin.host(),
        origin = origin.url(),
        version = env!("CARGO_PKG_VERSION"),
    );
    for (name, value) in headers {
        if name.chars().any(|c| !(c.is_ascii_alphanumeric() || c == '-')) || value.chars().any(|c| c.is_control()) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "a header name or value holds a character HTTP does not allow"));
        }
        text.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some(body) = body {
        text.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    text.push_str("\r\n");
    let mut bytes = text.into_bytes();
    if let Some(body) = body {
        bytes.extend_from_slice(body);
    }
    Ok(bytes)
}

/// The status line and headers of a response.
fn read_head(reader: &mut impl BufRead) -> io::Result<(u16, Vec<(String, String)>)> {
    let mut total = 0;
    let mut line = String::new();
    reader.read_line(&mut line)?;
    total += line.len();
    let mut parts = line.trim_end().splitn(3, ' ');
    let version = parts.next().unwrap_or_default();
    if !version.starts_with("HTTP/1.") {
        return Err(invalid("the console did not answer with HTTP/1.x"));
    }
    let status = parts.next().and_then(|code| code.parse::<u16>().ok()).ok_or_else(|| invalid("the console sent no status code"))?;
    let mut headers = Vec::new();
    loop {
        line.clear();
        let read = reader.read_line(&mut line)?;
        total += read;
        if read == 0 {
            return Err(invalid("the console closed the connection inside the headers"));
        }
        if total > MAX_HEAD {
            return Err(invalid("the console sent too many headers"));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
    Ok((status, headers))
}

/// Decodes `Transfer-Encoding: chunked` as it is read; trailers are skipped.
pub struct Chunked<R: BufRead> {
    inner: R,
    left: usize,
    done: bool,
}

impl<R: BufRead> Chunked<R> {
    pub fn new(inner: R) -> Chunked<R> {
        Chunked { inner, left: 0, done: false }
    }

    fn next_chunk(&mut self) -> io::Result<()> {
        let mut line = String::new();
        if self.inner.read_line(&mut line)? == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the stream ended inside a chunk header"));
        }
        let size = line.trim_end().split(';').next().unwrap_or_default().trim();
        self.left = usize::from_str_radix(size, 16).map_err(|_| invalid("a chunk size is not hexadecimal"))?;
        if self.left == 0 {
            // Trailers, up to the empty line.
            loop {
                line.clear();
                if self.inner.read_line(&mut line)? == 0 || line.trim_end().is_empty() {
                    break;
                }
            }
            self.done = true;
        }
        Ok(())
    }
}

impl<R: BufRead> Read for Chunked<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.done || buf.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            self.next_chunk()?;
            if self.done {
                return Ok(0);
            }
        }
        let want = buf.len().min(self.left);
        let read = self.inner.read(&mut buf[..want])?;
        if read == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "the stream ended inside a chunk"));
        }
        self.left -= read;
        if self.left == 0 {
            let mut crlf = String::new();
            self.inner.read_line(&mut crlf)?;
        }
        Ok(read)
    }
}

fn read_limited(reader: &mut impl Read, out: &mut Vec<u8>) -> io::Result<()> {
    let read = reader.take(MAX_BODY as u64 + 1).read_to_end(out)?;
    if read > MAX_BODY {
        return Err(invalid("the console's answer is larger than this client reads"));
    }
    Ok(())
}

/// Send one request and read the whole response.
pub fn send(origin: &Origin, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&[u8]>, timeout: Duration) -> io::Result<Response> {
    let request = head(origin, method, path, headers, body)?;
    let mut stream = origin.connect(timeout)?;
    stream.write_all(&request)?;
    stream.flush()?;
    let mut reader = BufReader::new(stream);
    let (status, headers) = read_head(&mut reader)?;
    let mut body = Vec::new();
    let chunked = header(&headers, "transfer-encoding").is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    if chunked {
        read_limited(&mut Chunked::new(reader), &mut body)?;
    } else if let Some(length) = header(&headers, "content-length").and_then(|value| value.parse::<usize>().ok()) {
        if length > MAX_BODY {
            return Err(invalid("the console's answer is larger than this client reads"));
        }
        body.resize(length, 0);
        reader.read_exact(&mut body)?;
    } else {
        read_limited(&mut reader, &mut body)?;
    }
    Ok(Response { status, headers, body })
}

/// An open response whose body is read as it arrives: the live event stream.
pub struct Stream {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Box<dyn BufRead + Send>,
    /// The socket, to shut it down from another thread and so end a blocked read.
    pub socket: TcpStream,
}

/// Open a long-lived GET. `idle` is the longest wait for the next bytes before the read fails.
pub fn open_stream(origin: &Origin, path: &str, headers: &[(&str, &str)], idle: Duration) -> io::Result<Stream> {
    let request = head(origin, "GET", path, headers, None)?;
    let mut stream = origin.connect(idle)?;
    let socket = stream.try_clone()?;
    stream.write_all(&request)?;
    stream.flush()?;
    let mut reader = BufReader::new(stream);
    let (status, headers) = read_head(&mut reader)?;
    let chunked = header(&headers, "transfer-encoding").is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
    let body: Box<dyn BufRead + Send> = if chunked { Box::new(BufReader::new(Chunked::new(reader))) } else { Box::new(reader) };
    Ok(Stream { status, headers, body, socket })
}

/// End a stream's blocked read from another thread.
pub fn shut(socket: &TcpStream) {
    let _ = socket.shutdown(Shutdown::Both);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn accepts_only_loopback_addresses() {
        let origin = Origin::parse("http://127.0.0.1:52011/").expect("loopback");
        assert_eq!(origin.host(), "127.0.0.1:52011");
        assert_eq!(origin.url(), "http://127.0.0.1:52011");
        assert_eq!(origin.port(), 52011);
        assert_eq!(Origin::parse("HTTP://LocalHost:8080").expect("localhost").host(), "localhost:8080");
        assert_eq!(Origin::parse("http://[::1]:9000").expect("v6").host(), "[::1]:9000");
        assert!(Origin::parse("http://127.0.0.1:52011/#/specs?lens=review").is_ok());
        for refused in [
            "http://0.0.0.0:52011",
            "http://192.168.1.4:52011",
            "http://example.com:80",
            "http://127.0.0.2:52011",
            "http://localhost.example.com:80",
            "https://127.0.0.1:52011",
            "127.0.0.1:52011",
            "http://127.0.0.1",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            "http://user@127.0.0.1:52011",
            "http://127.0.0.1:52011/api/console/catalog",
            "http://evil.test@127.0.0.1:52011",
            "http://[::2]:52011",
        ] {
            assert!(Origin::parse(refused).is_err(), "{refused} was accepted");
        }
    }

    #[test]
    fn refuses_paths_and_headers_that_could_split_a_request() {
        let origin = Origin::parse("http://127.0.0.1:1").expect("origin");
        assert!(head(&origin, "GET", "/api/x\r\nX-Evil: 1", &[], None).is_err());
        assert!(head(&origin, "GET", "api/x", &[], None).is_err());
        assert!(head(&origin, "GET", "/a b", &[], None).is_err());
        assert!(head(&origin, "GET", "/ok", &[("x-test", "a\r\nb")], None).is_err());
        let text = String::from_utf8(head(&origin, "POST", "/api/action/render", &[("Content-Type", "application/json")], Some(b"{}")).expect("head")).expect("utf8");
        assert!(text.starts_with("POST /api/action/render HTTP/1.1\r\nHost: 127.0.0.1:1\r\nOrigin: http://127.0.0.1:1\r\n"));
        assert!(text.ends_with("Content-Length: 2\r\n\r\n{}"));
    }

    #[test]
    fn decodes_chunked_bodies() {
        let raw = b"4\r\nWiki\r\n6;ext=1\r\npedia \r\nE\r\nin \r\n\r\nchunks.\r\n0\r\nTrailer: x\r\n\r\n";
        let mut out = String::new();
        Chunked::new(&raw[..]).read_to_string(&mut out).expect("chunked");
        assert_eq!(out, "Wikipedia in \r\n\r\nchunks.");
        let mut broken = String::new();
        assert!(Chunked::new(&b"zz\r\n"[..]).read_to_string(&mut broken).is_err());
    }

    /// A one-shot server on an ephemeral loopback port that answers with `answer`.
    fn serve(answer: &'static [u8]) -> (Origin, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let handle = thread::spawn(move || {
            let (mut socket, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(socket.try_clone().expect("clone"));
            let mut request = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).expect("read") == 0 || line == "\r\n" {
                    break;
                }
                request.push_str(&line);
            }
            socket.write_all(answer).expect("write");
            request
        });
        (Origin::parse(&format!("http://127.0.0.1:{port}")).expect("origin"), handle)
    }

    #[test]
    fn reads_content_length_and_chunked_responses() {
        let (origin, server) = serve(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}");
        let response = send(&origin, "GET", "/healthz", &[("Accept", "application/json")], None, Duration::from_secs(5)).expect("response");
        assert_eq!(response.status, 200);
        assert_eq!(response.text(), "{\"ok\":true}");
        assert_eq!(response.header("content-type"), Some("application/json"));
        let request = server.join().expect("server");
        assert!(request.contains("Host: 127.0.0.1:"));
        assert!(request.contains("Accept: application/json"));

        let (origin, server) = serve(b"HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n");
        let response = send(&origin, "GET", "/api/check/doctor", &[], None, Duration::from_secs(5)).expect("response");
        assert_eq!((response.status, response.text().as_str()), (503, "hello"));
        server.join().expect("server");
    }
}
