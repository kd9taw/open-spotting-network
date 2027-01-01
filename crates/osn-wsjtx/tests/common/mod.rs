//! Builds datagrams byte by byte from the layout in WSJT-X's NetworkMessage.hpp, separately
//! from the decoder under test. No radio is on the development machine, so these stand in
//! for captured packets until the first real session.
#![allow(dead_code)]

pub struct Packet(pub Vec<u8>);

impl Packet {
    pub fn new(kind: u32) -> Self {
        let mut p = Packet(Vec::new());
        p.u32(0xadbc_cbda).u32(3).u32(kind).str("WSJT-X");
        p
    }
    pub fn u8(&mut self, v: u8) -> &mut Self { self.0.push(v); self }
    pub fn bool(&mut self, v: bool) -> &mut Self { self.u8(v as u8) }
    pub fn u32(&mut self, v: u32) -> &mut Self { self.0.extend(v.to_be_bytes()); self }
    pub fn i32(&mut self, v: i32) -> &mut Self { self.0.extend(v.to_be_bytes()); self }
    pub fn u64(&mut self, v: u64) -> &mut Self { self.0.extend(v.to_be_bytes()); self }
    pub fn f64(&mut self, v: f64) -> &mut Self { self.0.extend(v.to_be_bytes()); self }
    pub fn str(&mut self, s: &str) -> &mut Self { self.u32(s.len() as u32); self.0.extend(s.as_bytes()); self }
    pub fn null_str(&mut self) -> &mut Self { self.u32(0xffff_ffff) }
    /// A QDateTime in UTC.
    pub fn datetime(&mut self, unix: u64) -> &mut Self {
        self.u64(2_440_588 + unix / 86_400).u32((unix % 86_400) as u32 * 1000).u8(1)
    }
}

pub struct StatusFields<'a> {
    pub dial_hz: u64,
    pub mode: &'a str,
    pub dx_call: &'a str,
    pub tx_enabled: bool,
    pub transmitting: bool,
    pub decoding: bool,
    pub de_call: &'a str,
    pub de_grid: &'a str,
    pub tx_message: Option<&'a str>,
}

impl Default for StatusFields<'_> {
    fn default() -> Self {
        Self { dial_hz: 14_074_000, mode: "FT8", dx_call: "", tx_enabled: false, transmitting: false, decoding: false, de_call: "W9XYZ", de_grid: "EN52wa", tx_message: Some("") }
    }
}

pub fn status(f: StatusFields) -> Vec<u8> {
    let mut p = Packet::new(1);
    p.u64(f.dial_hz).str(f.mode).str(f.dx_call).str("-10").str(f.mode)
        .bool(f.tx_enabled).bool(f.transmitting).bool(f.decoding).u32(1500).u32(1200)
        .str(f.de_call).str(f.de_grid).str("").bool(false).null_str().bool(false)
        .u8(0).u32(0xffff_ffff).u32(15).str("Default");
    if let Some(m) = f.tx_message { p.str(m); }
    p.0
}

/// `time_of_day` is seconds since midnight UTC.
pub fn decode(time_of_day: u32, snr: i32, message: &str) -> Vec<u8> {
    let mut p = Packet::new(2);
    p.bool(true).u32(time_of_day * 1000).i32(snr).f64(0.3).u32(1234).str("~").str(message).bool(false).bool(false);
    p.0
}

pub fn qso_logged(time_off: u64, dx_call: &str, dial_hz: u64, mode: &str, power: &str, time_on: u64) -> Vec<u8> {
    let mut p = Packet::new(5);
    p.datetime(time_off).str(dx_call).str("FN42").u64(dial_hz).str(mode).str("-10").str("-12")
        .str(power).str("").str("").datetime(time_on).str("").str("W9XYZ").str("EN52").str("").str("").str("");
    p.0
}

/// `datagram` as the program with this id sends it: WSJT-X gives its own name, with the rig
/// name of an instance started with one ("WSJT-X - xxx"); JTDX the same.
pub fn sent_by(id: &str, datagram: &[u8]) -> Vec<u8> {
    let mut p = Packet(datagram[..12].to_vec());
    p.str(id);
    p.0.extend(&datagram[16 + "WSJT-X".len()..]);
    p.0
}
