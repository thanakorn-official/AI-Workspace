//! An encrypted connection between two PCs that have the same key: Noise's NNpsk0 pattern, which
//! also makes new keys for each connection. Without the key it does not come about.

use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use snow::{Builder, TransportState};

const PATTERN: &str = "Noise_NNpsk0_25519_ChaChaPoly_BLAKE2s";
const PROLOGUE: &[u8] = b"ai workspace projects 1";
const TAG: usize = 16;
/// The most one encrypted message holds, and one byte that says whether more follows.
const MOST: usize = 65_535 - TAG - 1;
const GREETING: Duration = Duration::from_secs(5);
/// Git can work for a while before it has something to send.
const PATIENCE: Duration = Duration::from_secs(300);

pub struct Link {
    stream: TcpStream,
    state: TransportState,
    sealed: Vec<u8>,
    plain: Vec<u8>,
}

fn broken(error: snow::Error) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error.to_string())
}

fn write_frame(stream: &mut TcpStream, frame: &[u8]) -> io::Result<()> {
    stream.write_all(&(frame.len() as u16).to_be_bytes())?;
    stream.write_all(frame)
}

fn read_frame(stream: &mut TcpStream, buffer: &mut Vec<u8>) -> io::Result<()> {
    let mut length = [0; 2];
    stream.read_exact(&mut length)?;
    buffer.resize(u16::from_be_bytes(length).into(), 0);
    stream.read_exact(buffer)
}

impl Link {
    /// `calls` is whether this PC began the connection. The PC that answers knows the other one has
    /// the key only once it has read a message: what came before may be a recording.
    pub fn open(mut stream: TcpStream, secret: &[u8; 32], calls: bool) -> io::Result<Link> {
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(GREETING))?;
        stream.set_write_timeout(Some(GREETING))?;
        let params = PATTERN.parse().map_err(broken)?;
        let builder = Builder::new(params).prologue(PROLOGUE).map_err(broken)?;
        let builder = builder.psk(0, secret).map_err(broken)?;
        let mut state = if calls {
            builder.build_initiator()
        } else {
            builder.build_responder()
        }
        .map_err(broken)?;
        let mut sealed = Vec::new();
        let mut out = [0; 256];
        for turn in [calls, !calls] {
            if turn {
                let length = state.write_message(&[], &mut out).map_err(broken)?;
                write_frame(&mut stream, &out[..length])?;
            } else {
                read_frame(&mut stream, &mut sealed)?;
                state.read_message(&sealed, &mut out).map_err(broken)?;
            }
        }
        Ok(Link {
            stream,
            state: state.into_transport_mode().map_err(broken)?,
            sealed,
            plain: vec![0; MOST + TAG + 1],
        })
    }

    /// After the other side is known to have the key.
    pub fn wait_longer(&self) -> io::Result<()> {
        self.stream.set_read_timeout(Some(PATIENCE))?;
        self.stream.set_write_timeout(Some(PATIENCE))
    }

    fn send_part(&mut self, bytes: &[u8], last: bool) -> io::Result<()> {
        let mut plain = Vec::with_capacity(bytes.len() + 1);
        plain.push(u8::from(last));
        plain.extend(bytes);
        self.sealed.resize(plain.len() + TAG, 0);
        let length = self
            .state
            .write_message(&plain, &mut self.sealed)
            .map_err(broken)?;
        write_frame(&mut self.stream, &self.sealed[..length])
    }

    /// The length of the part now in `plain`, which starts after its first byte.
    fn receive_part(&mut self) -> io::Result<(usize, bool)> {
        read_frame(&mut self.stream, &mut self.sealed)?;
        let length = self
            .state
            .read_message(&self.sealed, &mut self.plain)
            .map_err(broken)?;
        match (length, self.plain[0]) {
            (1.., last @ (0 | 1)) => Ok((length - 1, last == 1)),
            _ => Err(io::ErrorKind::InvalidData.into()),
        }
    }

    /// One whole message.
    pub fn send(&mut self, message: &[u8]) -> io::Result<()> {
        let mut stream = self.sender();
        stream.write_all(message)?;
        stream.finish()
    }

    /// One whole message of up to `most` bytes.
    pub fn receive(&mut self, most: usize) -> io::Result<Vec<u8>> {
        let mut message = Vec::new();
        let mut stream = self.receiver();
        // One byte more shows that it is too long.
        (&mut stream)
            .take(most as u64 + 1)
            .read_to_end(&mut message)?;
        if message.len() > most {
            return Err(io::ErrorKind::InvalidData.into());
        }
        Ok(message)
    }

    /// Sends one message whose length is not known yet; `finish` ends it.
    pub fn sender(&mut self) -> Sender<'_> {
        Sender {
            link: self,
            waiting: Vec::with_capacity(MOST),
        }
    }

    /// Reads one message as it arrives.
    pub fn receiver(&mut self) -> Receiver<'_> {
        Receiver {
            link: self,
            at: 0,
            end: 0,
            last: false,
        }
    }
}

pub struct Sender<'l> {
    link: &'l mut Link,
    waiting: Vec<u8>,
}

impl Sender<'_> {
    pub fn finish(self) -> io::Result<()> {
        self.link.send_part(&self.waiting, true)
    }
}

impl Write for Sender<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.waiting.len() == MOST {
            self.link.send_part(&self.waiting, false)?;
            self.waiting.clear();
        }
        let taken = bytes.len().min(MOST - self.waiting.len());
        self.waiting.extend(&bytes[..taken]);
        Ok(taken)
    }

    /// Nothing: parts go out when they are full, and at the end.
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub struct Receiver<'l> {
    link: &'l mut Link,
    at: usize,
    end: usize,
    last: bool,
}

impl Receiver<'_> {
    /// Reads what is left of the message, so the next one can follow.
    pub fn finish(mut self) -> io::Result<()> {
        io::copy(&mut self, &mut io::sink()).map(drop)
    }
}

impl Read for Receiver<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        while self.at == self.end {
            if self.last {
                return Ok(0);
            }
            let (length, last) = self.link.receive_part()?;
            (self.at, self.end, self.last) = (1, length + 1, last);
        }
        let length = buffer.len().min(self.end - self.at);
        buffer[..length].copy_from_slice(&self.link.plain[self.at..self.at + length]);
        self.at += length;
        Ok(length)
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::thread;

    use super::*;

    fn pair(ours: [u8; 32], theirs: [u8; 32]) -> (io::Result<Link>, io::Result<Link>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let to = listener.local_addr().unwrap();
        let other = thread::spawn(move || Link::open(TcpStream::connect(to)?, &theirs, true));
        let ours = Link::open(listener.accept().unwrap().0, &ours, false);
        (ours, other.join().unwrap())
    }

    #[test]
    fn messages_of_any_length_arrive_whole_and_in_order() {
        let (ours, theirs) = pair([7; 32], [7; 32]);
        let (mut ours, mut theirs) = (ours.unwrap(), theirs.unwrap());
        let long: Vec<u8> = (0..MOST * 2 + 5).map(|n| (n % 251) as u8).collect();
        let sent = long.clone();
        let sender = thread::spawn(move || {
            theirs.send(b"").unwrap();
            theirs.send(&sent).unwrap();
            theirs.send(&sent[..MOST]).unwrap();
            theirs.send(b"end").unwrap();
            theirs
        });
        assert_eq!(ours.receive(10).unwrap(), b"");
        assert_eq!(ours.receive(long.len()).unwrap(), long);
        // Only looked at, then the rest is passed over.
        let mut part = ours.receiver();
        part.read_exact(&mut [0; 10]).unwrap();
        part.finish().unwrap();
        assert_eq!(ours.receive(3).unwrap(), b"end");
        let mut theirs = sender.join().unwrap();
        ours.send(b"too long").unwrap();
        assert!(theirs.receive(3).is_err());
        drop(ours);
        assert!(theirs.receive(100).is_err());
    }

    #[test]
    fn another_key_gets_nowhere() {
        let (ours, theirs) = pair([1; 32], [2; 32]);
        assert!(ours.is_err() && theirs.is_err());
    }
}
