//! Whole messages on a connection that Cast made to AI Workspace on another PC. Cast has encrypted it
//! and has asked whether the two PCs let each other do this.

use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::time::Duration;

/// The most one part holds, besides the byte that says whether more follows.
const MOST: usize = 65_534;
const GREETING: Duration = Duration::from_secs(10);
/// Git can work for a while before it has something to send.
const PATIENCE: Duration = Duration::from_secs(300);

pub struct Link {
    stream: TcpStream,
    /// One part, after its first byte.
    part: Vec<u8>,
}

impl Link {
    pub fn new(stream: TcpStream) -> io::Result<Link> {
        stream.set_nonblocking(false)?;
        stream.set_nodelay(true)?;
        stream.set_read_timeout(Some(GREETING))?;
        stream.set_write_timeout(Some(GREETING))?;
        Ok(Link {
            stream,
            part: Vec::new(),
        })
    }

    /// Once the other side has begun to answer, or has asked something that makes sense.
    pub fn wait_longer(&self) -> io::Result<()> {
        self.stream.set_read_timeout(Some(PATIENCE))?;
        self.stream.set_write_timeout(Some(PATIENCE))
    }

    /// Ends the connection once the other side has read everything and has hung up.
    ///
    /// Closing it at once could take back what is still on its way: a program that this one starts at
    /// that moment, such as Git, holds the connection too, and Windows breaks it off when that one ends.
    pub fn hang_up(mut self) {
        if self.stream.shutdown(Shutdown::Write).is_ok() {
            // Nothing is expected any more, but it may say something.
            _ = io::copy(&mut self.stream, &mut io::sink());
        }
        _ = self.stream.shutdown(Shutdown::Both);
    }

    fn send_part(&mut self, bytes: &[u8], last: bool) -> io::Result<()> {
        let mut frame = Vec::with_capacity(bytes.len() + 3);
        frame.extend((bytes.len() as u16 + 1).to_be_bytes());
        frame.push(u8::from(last));
        frame.extend(bytes);
        self.stream.write_all(&frame)
    }

    /// Reads the next part into `part`, and says whether it is the last one.
    fn receive_part(&mut self) -> io::Result<bool> {
        let mut head = [0; 3];
        self.stream.read_exact(&mut head)?;
        let length = u16::from_be_bytes([head[0], head[1]]);
        let (1.., last @ (0 | 1)) = (length, head[2]) else {
            return Err(io::ErrorKind::InvalidData.into());
        };
        self.part.resize(usize::from(length) - 1, 0);
        self.stream.read_exact(&mut self.part)?;
        Ok(last == 1)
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
            self.last = self.link.receive_part()?;
            (self.at, self.end) = (0, self.link.part.len());
        }
        let length = buffer.len().min(self.end - self.at);
        buffer[..length].copy_from_slice(&self.link.part[self.at..self.at + length]);
        self.at += length;
        Ok(length)
    }
}

#[cfg(test)]
mod tests {
    use std::net::TcpListener;
    use std::thread;

    use super::*;

    fn pair() -> (Link, Link) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let there = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let here = listener.accept().unwrap().0;
        (Link::new(here).unwrap(), Link::new(there).unwrap())
    }

    #[test]
    fn messages_of_any_length_arrive_whole_and_in_order() {
        let (mut ours, mut theirs) = pair();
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
    fn nobody_hangs_up_before_all_is_read() {
        let (mut ours, mut theirs) = pair();
        let long = vec![7; MOST * 3];
        let sent = long.clone();
        let sender = thread::spawn(move || {
            theirs.send(&sent).unwrap();
            theirs.hang_up();
        });
        // As a slow PC would.
        thread::sleep(Duration::from_millis(300));
        assert!(!sender.is_finished());
        assert_eq!(ours.receive(long.len()).unwrap(), long);
        // It hears that nothing follows, before the connection is gone.
        assert_eq!(ours.stream.read(&mut [0]).unwrap(), 0);
        assert!(!sender.is_finished());
        drop(ours);
        sender.join().unwrap();
    }

    #[test]
    fn what_is_no_message_is_refused() {
        for nonsense in [&b"\0\0\x01"[..], b"\0\x01\x02", b"GET / HTTP/1.1"] {
            let (mut ours, mut theirs) = pair();
            theirs.stream.write_all(nonsense).unwrap();
            drop(theirs);
            assert!(ours.receive(100).is_err());
        }
    }
}
