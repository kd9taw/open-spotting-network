//! The history upload's day parts (decisions 165 and 167 e): one UTC day of ALL.TXT, read by
//! [`crate::HistoryDays`], as `heard` batches marked `hist`, ready to be sent when the
//! operator presses the button. Nothing here reads a file or sends anything.
//!
//! - **Whose decodes.** ALL.TXT carries no station identity, but the operator's own
//!   transmissions do. A day's callsign is the one its transmissions show; on a day showing
//!   more than one, each decode goes with the transmission nearest it in time. The locator is
//!   the one shown by the nearest transmission under that callsign, on any day. A day with no
//!   transmission, or none showing a callsign, uses today's settings and is marked `settings`.
//! - **Prefixes** (decision 270). A day whose transmissions show a callsign with a prefix
//!   (KH1/Q0DX) is listed under it as sent, whole, also where the day shows the plain callsign
//!   too: one part a day is kept for a callsign. It is stored under the plain callsign
//!   (decision 98), and takes no locator the plain callsign showed.
//! - **Earlier callsigns.** A part under a callsign other than today's, or a day whose
//!   transmissions show none, or show a prefix, is flagged `other_call`: sent only if the operator ticks it.
//! - **Live wins.** Nothing stamped at or after `before`, the moment live `heard` began, is in
//!   a part.
//! - **The same batches as live.** Slots, empty-slot inference and every check the server
//!   makes come from [`HeardBuilder`], so a part holds what live sending would have sent, but
//!   for one case live can tell and history cannot: a JTDX set to write only the decodes that
//!   hold my callsign (WriteDecodedALLTXT off), which live sends nothing from. The Companion
//!   skips a JTDX whose settings say so now; here, JTDX's share of a callsign's day is left out
//!   when every decode in it holds that callsign, and its lines counted in `mine_only`.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use osn_outcome::base_call;
use osn_outcome::heard::{HeardBuilder, HeardDecode, HistoryBatch, TxSent};

use crate::cut_locators;

use crate::heard::{called, decoded_sender, WORKED_HEARD_S};
use crate::history::{exchanged, own_grid, sender, sender_known, DayStation, HistoryDay, HistoryDecode, HistoryTx, Layout};

const DAY: u64 = 86_400;

/// The station as the decoding program's settings give it now.
#[derive(Clone, Copy, Debug)]
pub struct Today<'a> {
    pub call: &'a str,
    pub grid: &'a str,
}

/// Whether `call`, as sent, has a prefix before the plain callsign: KH1/Q0DX, not Q0DX/P.
fn prefixed(call: &str) -> bool {
    call.contains('/') && call.split('/').next() != Some(base_call(call).as_str())
}

/// What each callsign of one day is listed under, by plain callsign, given every callsign the
/// day's transmissions show as sent: the form or forms with a prefix if any, else itself.
pub fn day_groups(sent_as: impl IntoIterator<Item = String>) -> BTreeMap<String, String> {
    let mut forms: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for call in sent_as {
        let with_prefix = forms.entry(base_call(&call)).or_default();
        if prefixed(&call) {
            with_prefix.insert(call);
        }
    }
    forms.into_iter().map(|(base, f)| if f.is_empty() { (base.clone(), base) } else { (base, f.into_iter().collect::<Vec<_>>().join(", ")) }).collect()
}

/// Every locator the operator's transmissions showed, by callsign and time: the plain callsign,
/// or as sent where it has a prefix.
#[derive(Debug, Default)]
pub struct GridBook {
    by_call: HashMap<String, BTreeMap<u64, String>>,
}

impl GridBook {
    pub fn new() -> Self {
        Self::default()
    }

    /// Notes the locator `tx` shows, if it shows one and a callsign.
    pub fn add(&mut self, tx: &HistoryTx) {
        if let (Some(call), Some(grid)) = (sender(&tx.message), own_grid(&tx.message)) {
            let call = if prefixed(&call) { call } else { base_call(&call) };
            self.by_call.entry(call).or_default().insert(tx.t, grid);
        }
    }

    /// The locator `call` showed nearest to `t`; the earlier one on a tie.
    fn nearest(&self, call: &str, t: u64) -> Option<&str> {
        let times = self.by_call.get(call)?;
        let before = times.range(..=t).next_back();
        let after = times.range(t..).next();
        match (before, after) {
            (Some(b), Some(a)) => Some(if a.0 - t < t - b.0 { a.1 } else { b.1 }),
            (Some(x), None) | (None, Some(x)) => Some(x.1),
            (None, None) => None,
        }
        .map(String::as_str)
    }
}

/// One callsign's share of one UTC day, as batches.
#[derive(Debug, Clone, PartialEq)]
pub struct DayPart {
    /// The callsign the batches carry, without prefix or suffix.
    pub call: String,
    /// `yyyy-MM-dd`.
    pub date: String,
    /// Days since 1970.
    pub day: u64,
    /// What the operator ticks to send a flagged part: its callsign, as sent where it has a
    /// prefix, or empty when the day's
    /// transmissions show none.
    pub group: String,
    /// Skipped unless ticked: a callsign other than today's, one with a prefix, or none that
    /// could be read.
    pub other_call: bool,
    /// The callsign or locator is today's setting, not what that day's transmissions showed.
    pub settings: bool,
    /// Empty when all of the part was left out (`mine_only`).
    pub batches: Vec<HistoryBatch>,
    pub slots: u64,
    pub decodes: u64,
    /// Decodes left out for a value the server would refuse.
    pub unfit: u64,
    /// JTDX lines left out: JTDX's share of the day held only decodes with the callsign in them.
    pub mine_only: u64,
}

/// `day` as parts, one per callsign, in callsign order. `before`: the moment live `heard`
/// began; nothing stamped at or after it is used. `tx_text`: transmitting slots carry the
/// message, its locator cut to four characters, and the audio offset where the line has one
/// (decisions 202, 210 and 212); never a power, which ALL.TXT does not hold.
pub fn day_parts(day: &HistoryDay, book: &GridBook, today: Today, app: &str, before: u64, tx_text: bool) -> Vec<DayPart> {
    let mine = base_call(today.call);
    // Transmissions showing a callsign, in time order, for a day showing more than one: read
    // as the day's station was, a locator-shaped sender by the callsigns the day shows.
    let shown = |c: &str| match &day.station {
        DayStation::Call { call, .. } => call == c,
        DayStation::Mixed(calls) => calls.iter().any(|x| x == c),
        DayStation::Unknown | DayStation::NoTransmissions => false,
    };
    let sent_as: Vec<(u64, String)> = day.tx.iter().filter_map(|x| sender_known(&x.message, &shown).map(|c| (x.t, c))).collect();
    let listed = day_groups(sent_as.iter().map(|(_, c)| c.clone()));
    let mut senders: Vec<(u64, String)> = sent_as.into_iter().map(|(t, c)| (t, base_call(&c))).collect();
    // Each station decoded sending, by base call: the slots it was heard in. The station my
    // message calls is the call being worked when it was heard in the `WORKED_HEARD_S` before
    // (decision 210), as live.
    let mut heard: HashMap<String, Vec<u64>> = HashMap::new();
    for d in &day.decodes {
        if let Some(from) = decoded_sender(&d.message) {
            heard.entry(from).or_default().push(d.slot_start);
        }
    }
    // So is a station the day's own transmissions sent an exchange to and that was decoded
    // sending that day, all day: live keeps it whole as WSJT-X's DX call, which history does
    // not have. Never one not decoded that day ("JO22OI Q0AAA 73"): live would cut it too.
    let exchanges: HashSet<(String, String)> = day.tx.iter().filter_map(|x| exchanged(&x.message)).collect();
    let worked = |message: &str, me: &str, t: u64| {
        called(message, me).filter(|c| (exchanges.contains(&(base_call(me), c.clone())) && heard.contains_key(c)) || heard.get(c).is_some_and(|ts| ts.iter().any(|&h| h <= t && t <= h + WORKED_HEARD_S)))
    };
    senders.sort();
    let owner = |t: u64| -> Option<String> {
        match &day.station {
            DayStation::Call { call, .. } => Some(call.clone()),
            DayStation::Mixed(_) => senders.iter().min_by_key(|(at, _)| (at.abs_diff(t), *at > t)).map(|(_, c)| c.clone()),
            DayStation::Unknown | DayStation::NoTransmissions => None,
        }
    };
    let mut groups: BTreeMap<Option<String>, (Vec<&HistoryDecode>, Vec<&HistoryTx>)> = BTreeMap::new();
    for d in day.decodes.iter().filter(|d| d.slot_start < before) {
        groups.entry(owner(d.slot_start)).or_default().0.push(d);
    }
    for x in day.tx.iter().filter(|x| x.slot_half() / 2 < before) {
        groups.entry(owner(x.t)).or_default().1.push(x);
    }

    let mut out: Vec<DayPart> = groups
        .into_iter()
        .map(|(who, (decodes, txs))| {
            let first = decodes.iter().map(|d| d.slot_start).chain(txs.iter().map(|x| x.t)).min().unwrap_or(day.day * DAY);
            let (call, group, other_call) = match &who {
                Some(c) => {
                    let group = listed.get(c).unwrap_or(c);
                    (c.clone(), group.clone(), *group != mine)
                }
                None => (mine.clone(), String::new(), day.station == DayStation::Unknown),
            };
            // JTDX with "decoded messages" off writes only the decodes that hold my callsign
            // (WriteDecodedALLTXT; `a_jtdx_writing_only_my_decodes_sends_no_heard` live). Old
            // files do not say how it was set, so a JTDX share whose every decode holds the
            // callsign is taken for that and left out.
            let holds_call = |m: &str| m.split([' ', ';']).any(|w| !w.is_empty() && base_call(w.trim_matches(|c| c == '<' || c == '>')) == call);
            let jtdx = |l: Layout| l == Layout::Jtdx;
            let mine_only = decodes.iter().filter(|d| jtdx(d.layout)).all(|d| holds_call(&d.message));
            let (decodes, txs, mine_only) = if mine_only && decodes.iter().map(|d| d.layout).chain(txs.iter().map(|x| x.layout)).any(jtdx) {
                let left = (decodes.iter().filter(|d| jtdx(d.layout)).count() + txs.iter().filter(|x| jtdx(x.layout)).count()) as u64;
                (decodes.into_iter().filter(|d| !jtdx(d.layout)).collect(), txs.into_iter().filter(|x| !jtdx(x.layout)).collect(), left)
            } else {
                (decodes, txs, 0)
            };
            let grid = who.as_ref().and_then(|_| book.nearest(&group, first));
            let settings = grid.is_none();
            let grid = grid.unwrap_or(today.grid);
            let mut builders: BTreeMap<&'static str, HeardBuilder> = BTreeMap::new();
            for d in decodes {
                let decode = HeardDecode { df: d.df, snr: d.snr, dt: d.dt, msg: d.message.clone(), ap: d.ap, lowq: d.lowq };
                builder(&mut builders, d.layout, &call, grid, app, tx_text).decoded(d.slot_start, d.band, d.dial_hz, d.mode, decode);
            }
            for x in txs {
                // Stamped with the slot start, the second the line was written within it, or
                // up to a second before it: the live rule's slot (0.4.0 took the slot before).
                let start = x.slot_half() / 2;
                let msg = cut_locators(&x.message, &call, &worked(&x.message, &call, start).unwrap_or_default());
                let sent = TxSent { msg: Some(msg), df: x.df, power: None };
                builder(&mut builders, x.layout, &call, grid, app, tx_text).transmitted_with(start, x.band, x.dial_hz, x.mode, sent);
            }
            let unfit = builders.values().map(HeardBuilder::unfit).sum();
            // Every slot of the day has closed by then, and none is older than the server's limit.
            let batches: Vec<HistoryBatch> =
                builders.values_mut().flat_map(|b| b.tick((day.day + 1) * DAY + 3600)).map(|batch| HistoryBatch { batch, hist: true, settings, left: day.left }).collect();
            let slots = batches.iter().map(|b| b.batch.slots.len() as u64).sum();
            let decodes = batches.iter().flat_map(|b| &b.batch.slots).map(|s| s.dec.as_ref().map_or(0, Vec::len) as u64).sum();
            DayPart { call, date: day.date.clone(), day: day.day, group, other_call, settings, batches, slots, decodes, unfit, mine_only }
        })
        .filter(|p| !p.batches.is_empty() || p.mine_only > 0)
        .collect();
    out.sort_by(|a, b| (&a.call, &a.group).cmp(&(&b.call, &b.group)));
    out
}

fn builder<'a>(builders: &'a mut BTreeMap<&'static str, HeardBuilder>, layout: Layout, call: &str, grid: &str, app: &str, tx_text: bool) -> &'a mut HeardBuilder {
    let src = match layout {
        Layout::Wsjtx | Layout::WsjtxOld => "WSJT-X",
        Layout::Jtdx => "JTDX",
    };
    builders.entry(src).or_insert_with(|| {
        let mut b = HeardBuilder::new(call, grid, app, src);
        b.set_tx_text(tx_text);
        b
    })
}
