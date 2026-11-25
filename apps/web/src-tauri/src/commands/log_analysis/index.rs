use super::*;
use std::collections::{HashMap, HashSet};

mod parallel;

pub(super) const LARGE_FILE_BYTES: u64 = 64 * 1024 * 1024;
const SCAN_CHUNK_BYTES: usize = 1024 * 1024;

pub(super) fn byte_filter() -> &'static regex::bytes::Regex {
    static FILTER: OnceLock<regex::bytes::Regex> = OnceLock::new();
    FILTER.get_or_init(|| regex::bytes::Regex::new(PRE).expect("字节日志预过滤正则必须有效"))
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSessionAnchor {
    pub t: f64,
    pub kind: String,
    pub dungeon_id: Option<i64>,
    pub mode: Option<String>,
    pub boss: Option<i64>,
    pub diff: Option<i64>,
    pub floor_id: Option<i64>,
    pub level: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogIndexedSession {
    pub session_id: String,
    pub index: usize,
    pub version: u64,
    pub start: f64,
    pub enter_t: f64,
    pub end: f64,
    pub settle_t: Option<f64>,
    pub win: Option<bool>,
    pub player_time: Option<f64>,
    pub elapsed: Option<f64>,
    pub dungeon_id: Option<i64>,
    pub raw_dungeon_id: Option<i64>,
    pub anchor: Option<LogSessionAnchor>,
    #[serde(skip)]
    kills: Vec<IndexedKill>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSkillCount {
    pub eid: i64,
    pub pre: String,
    pub count: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogAnalysisContext {
    pub events: Vec<LogEvent>,
    pub skills: Vec<LogSkillCount>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogIndexSnapshot {
    pub source_id: String,
    pub generation: u64,
    pub context_version: u64,
    pub revision: u64,
    pub sessions: Vec<LogIndexedSession>,
    pub context: LogAnalysisContext,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub append_context: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_context_version: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_revision: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedKill {
    pub t: f64,
    pub bp: String,
    pub obj_id: i64,
    pub eid: Option<i64>,
    pub create_type: Option<String>,
    pub creator_id: Option<i64>,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub z: Option<f64>,
    pub reason: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSessionDetail {
    pub source_id: String,
    pub generation: u64,
    pub context_version: u64,
    pub session_id: String,
    pub version: u64,
    pub segment: LogIndexedSession,
    pub events: Vec<LogEvent>,
    pub kills: Vec<IndexedKill>,
    pub bytes_read: u64,
}

#[derive(Clone)]
struct EventLocation {
    t: f64,
    start: u64,
    end: u64,
}

struct EventWindows {
    times: Vec<f64>,
    prefix: Vec<u64>,
}

impl EventWindows {
    fn new(locations: &[EventLocation]) -> Self {
        let mut sorted: Vec<_> = locations.iter().collect();
        sorted.sort_by(|a, b| a.t.total_cmp(&b.t));
        let mut prefix = Vec::with_capacity(sorted.len() + 1);
        prefix.push(0u64);
        for l in &sorted {
            let fingerprint = l.start.wrapping_mul(0x9e3779b97f4a7c15)
                ^ l.end.rotate_left(17)
                ^ l.t.to_bits().rotate_left(31);
            prefix.push(prefix.last().unwrap().wrapping_add(fingerprint));
        }
        Self {
            times: sorted.iter().map(|l| l.t).collect(),
            prefix,
        }
    }

    fn fingerprint(&self, from: f64, to: f64) -> (u64, u64) {
        let lo = self.times.partition_point(|t| *t < from);
        let hi = self.times.partition_point(|t| *t <= to);
        (
            self.prefix[hi].wrapping_sub(self.prefix[lo]),
            (hi - lo) as u64,
        )
    }
}

#[derive(Default, Clone)]
struct EventClock {
    last_raw: Option<f64>,
    last_t: Option<f64>,
    offset: f64,
}

impl EventClock {
    fn stamp(&mut self, raw: f64) -> f64 {
        if !raw.is_finite() {
            return self.last_t.unwrap_or(0.0);
        }
        if self.last_raw.is_some_and(|last| raw < last - 60.0) {
            self.offset = self.last_t.unwrap_or(raw) + 1.0 - raw;
        }
        self.last_raw = Some(raw);
        let t = raw + self.offset;
        self.last_t = Some(t);
        t
    }
}

#[derive(PartialEq, Eq, Hash)]
enum KillKey {
    Eid(i64),
    Floor(u64),
    NonFinite(&'static str),
}

#[derive(Default)]
struct DeathIndex {
    kills: Vec<IndexedKill>,
    pending: Option<(usize, f64)>,
    reasons: HashMap<(i64, Option<i64>), String>,
}

impl DeathIndex {
    fn find(&self, obj_id: i64, t: f64, eid: Option<i64>) -> Option<usize> {
        for (i, k) in self.kills.iter().enumerate().rev() {
            let dt = t - k.t;
            if dt > 5.0 {
                break;
            }
            if dt < -5.0 || k.obj_id != obj_id {
                continue;
            }
            if matches!((eid, k.eid), (Some(a), Some(b)) if a != b) {
                continue;
            }
            return Some(i);
        }
        None
    }

    fn upsert(&mut self, k: IndexedKill) -> usize {
        if let Some(i) = self.find(k.obj_id, k.t, k.eid) {
            let prev = &mut self.kills[i];
            if prev.bp.is_empty() {
                prev.bp = k.bp;
            }
            if prev.eid.is_none() {
                prev.eid = k.eid;
            }
            if prev.create_type.is_none() {
                prev.create_type = k.create_type;
            }
            if prev.creator_id.is_none() {
                prev.creator_id = k.creator_id;
            }
            if prev.x.is_none() {
                prev.x = k.x;
            }
            if prev.y.is_none() {
                prev.y = k.y;
            }
            if prev.z.is_none() {
                prev.z = k.z;
            }
            if prev.reason.is_none() {
                prev.reason = k.reason;
            }
            return i;
        }
        self.kills.push(k);
        self.kills.len() - 1
    }

    fn feed(&mut self, event: &LogEvent) {
        match event {
            LogEvent::Death {
                t,
                bp,
                obj_id,
                eid,
                create_type,
                creator_id,
            } => {
                let i = self.upsert(Self::kill(
                    *t,
                    bp,
                    *obj_id,
                    Some(*eid),
                    Some(create_type),
                    Some(*creator_id),
                    "deadAnim",
                ));
                self.pending = Some((i, *t));
            }
            LogEvent::RealDead { t, bp, obj_id, .. } => {
                self.upsert(Self::kill(*t, bp, *obj_id, None, None, None, "realDead"));
            }
            LogEvent::DeadDetail {
                t,
                bp,
                obj_id,
                eid,
                create_type,
                creator_id,
            } => {
                if let Some(i) = self.find(*obj_id, *t, Some(*eid)) {
                    let k = &mut self.kills[i];
                    if k.bp.is_empty() {
                        k.bp = bp.clone();
                    }
                    k.eid = Some(*eid);
                    k.create_type = (!create_type.is_empty()).then(|| create_type.clone());
                    k.creator_id = Some(*creator_id);
                } else {
                    self.upsert(Self::kill(
                        *t,
                        bp,
                        *obj_id,
                        Some(*eid),
                        Some(create_type),
                        Some(*creator_id),
                        "detail",
                    ));
                }
            }
            LogEvent::DeathLoc { t, x, y, z } => {
                if let Some((i, old_t)) = self.pending.take() {
                    let k = &mut self.kills[i];
                    if *t - old_t <= 2.0
                        && k.x.is_none()
                        && [*x, *y, *z]
                            .iter()
                            .all(|v| v.is_finite() && v.abs() <= 200000.0)
                    {
                        k.x = Some(*x);
                        k.y = Some(*y);
                        k.z = Some(*z);
                    }
                }
            }
            LogEvent::Reason {
                t, obj_id, reason, ..
            } => {
                let found = self.find(*obj_id, *t, None);
                let eid = found.and_then(|i| self.kills[i].eid);
                if let Some(i) = found {
                    self.kills[i].reason = Some(reason.clone());
                }
                self.reasons.insert((*obj_id, eid), reason.clone());
            }
            _ => {}
        }
    }

    fn kill(
        t: f64,
        bp: &str,
        obj_id: i64,
        eid: Option<i64>,
        create_type: Option<&String>,
        creator_id: Option<i64>,
        source: &str,
    ) -> IndexedKill {
        IndexedKill {
            t,
            bp: bp.into(),
            obj_id,
            eid,
            create_type: create_type.filter(|s| !s.is_empty()).cloned(),
            creator_id,
            x: None,
            y: None,
            z: None,
            reason: None,
            source: source.into(),
        }
    }

    fn finalized(&self) -> Vec<IndexedKill> {
        let mut seen: HashMap<(i64, KillKey), usize> = HashMap::new();
        let mut out: Vec<IndexedKill> = Vec::new();
        for k in &self.kills {
            let mut k = k.clone();
            if k.reason.as_deref().unwrap_or("").is_empty() {
                if let Some(reason) = self.reasons.get(&(k.obj_id, k.eid)) {
                    k.reason = Some(reason.clone());
                }
            }
            let key = (
                k.obj_id,
                match k.eid {
                    Some(eid) => KillKey::Eid(eid),
                    None if k.t.is_finite() => KillKey::Floor(k.t.floor().to_bits()),
                    None if k.t.is_nan() => KillKey::NonFinite("NaN"),
                    None if k.t > 0.0 => KillKey::NonFinite("inf"),
                    None => KillKey::NonFinite("-inf"),
                },
            );
            if let Some(i) = seen.get(&key) {
                let prev = &mut out[*i];
                if prev.x.is_none() && k.x.is_some() {
                    prev.x = k.x;
                    prev.y = k.y;
                    prev.z = k.z;
                }
                if prev.reason.is_none() {
                    prev.reason = k.reason;
                }
            } else {
                seen.insert(key, out.len());
                out.push(k);
            }
        }
        out.sort_by(|a, b| a.t.total_cmp(&b.t));
        out
    }
}

#[derive(Clone)]
struct SettleIndex {
    t: f64,
    dungeon_id: i64,
    win: bool,
    player_time: Option<f64>,
    elapsed: Option<f64>,
}

#[derive(Clone)]
pub(super) struct IndexedLog {
    path: String,
    identity: Option<(u64, u64)>,
    snapshot_size: u64,
    pub(super) snapshot: LogIndexSnapshot,
    locations: Vec<EventLocation>,
}

impl IndexedLog {
    pub(super) fn detail(&self, session_id: &str) -> Result<LogSessionDetail, String> {
        self.validate()?;
        let segment = self
            .snapshot
            .sessions
            .iter()
            .find(|s| s.session_id == session_id)
            .ok_or_else(|| "日志场次索引不存在".to_string())?;
        let from = segment.enter_t.min(segment.start) - 300.0;
        let to = segment.settle_t.unwrap_or(segment.end).max(segment.end) + 20.0;
        let mut start = u64::MAX;
        let mut end = 0u64;
        for location in &self.locations {
            if location.t >= from && location.t <= to {
                start = start.min(location.start);
                end = end.max(location.end);
            }
        }
        if start == u64::MAX {
            start = 0;
            end = 0;
        }
        let mut file = File::open(&self.path).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        let mut lines = LineBuffer::new();
        lines.first = start == 0;
        let mut chunk = vec![0u8; READ_CHUNK_BYTES];
        let mut ranges = Vec::new();
        let mut pos = start;
        let mut base = start;
        let mut events = Vec::new();
        let mut parsed = Vec::new();
        let mut scratch = ParseScratch::new(patterns());
        let filter = byte_filter();
        let mut cursor = self.locations.partition_point(|l| l.start < start);
        while pos < end {
            let want = chunk.len().min((end - pos) as usize);
            let n = file.read(&mut chunk[..want]).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("日志文件读取期间被截断".into());
            }
            pos += n as u64;
            ranges.clear();
            let (_, consumed) = lines.push(&chunk[..n], &mut ranges);
            for range in ranges.drain(..) {
                let line_start = base + range.start as u64;
                if !pre_filter(&lines.buf[range.clone()], filter) {
                    continue;
                }
                let text = lines.text(range);
                parse_payload(text.as_ref(), 0.0, patterns(), &mut scratch, &mut parsed);
                for mut event in parsed.drain(..) {
                    let location = self
                        .locations
                        .get(cursor)
                        .ok_or_else(|| "日志索引已失效".to_string())?;
                    if location.start != line_start
                        && !(start == 0 && line_start == 3 && location.start == 0)
                    {
                        return Err("日志索引已失效".into());
                    }
                    set_event_time(&mut event, location.t);
                    events.push(event);
                    cursor += 1;
                }
            }
            lines.compact(consumed);
            base += consumed as u64;
        }
        self.validate()?;
        Ok(LogSessionDetail {
            source_id: self.snapshot.source_id.clone(),
            generation: self.snapshot.generation,
            context_version: self.snapshot.context_version,
            session_id: segment.session_id.clone(),
            version: segment.version,
            segment: segment.clone(),
            events,
            kills: segment.kills.clone(),
            bytes_read: end - start,
        })
    }

    fn validate(&self) -> Result<(), String> {
        let metadata = fs::metadata(&self.path).map_err(|_| "日志文件不可访问".to_string())?;
        if file_identity(&metadata) != self.identity || metadata.len() < self.snapshot_size {
            return Err("日志文件已替换或截断，索引已失效".into());
        }
        Ok(())
    }
}

pub(super) struct IndexScanner {
    pub(super) file: File,
    path: String,
    identity: Option<(u64, u64)>,
    source_id: String,
    generation: u64,
    version: u64,
    context_version: u64,
    skill_events_count: u64,
    pub(super) pos: u64,
    base: u64,
    pub(super) lines_read: u64,
    lines: LineBuffer,
    parser: LogParser,
    prefix: Option<[u8; 25]>,
    clock: EventClock,
    locations: Vec<EventLocation>,
    deaths: DeathIndex,
    context: Vec<LogEvent>,
    skills: HashMap<(i64, i64), (u64, f64, usize)>,
    anchors: Vec<LogSessionAnchor>,
    settles: Vec<SettleIndex>,
    pub(super) live: bool,
    pub(super) live_events: Vec<LogEvent>,
}

impl IndexScanner {
    pub(super) fn new(path: &str, source_id: &str, generation: u64) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        let identity = file_identity(&file.metadata().map_err(|e| e.to_string())?);
        Ok(Self {
            file,
            path: path.into(),
            identity,
            source_id: source_id.into(),
            generation,
            version: 0,
            context_version: 0,
            skill_events_count: 0,
            pos: 0,
            base: 0,
            lines_read: 0,
            lines: LineBuffer::new(),
            parser: LogParser::new(0.0),
            prefix: None,
            clock: EventClock::default(),
            locations: Vec::new(),
            deaths: DeathIndex::default(),
            context: Vec::new(),
            skills: HashMap::new(),
            anchors: Vec::new(),
            settles: Vec::new(),
            live: false,
            live_events: Vec::new(),
        })
    }

    /// 初始历史扫描按硬件预算并行，失败后仅对仍有效的同一来源退回顺序扫描。
    pub(super) fn scan_history(
        &mut self,
        limit: u64,
        stop: &AtomicBool,
        progress: impl FnMut(u64, u64),
    ) -> Result<bool, String> {
        let options = parallel::ParallelOptions::for_history(limit);
        self.scan_history_with(limit, stop, progress, options)
    }

    fn scan_history_with(
        &mut self,
        limit: u64,
        stop: &AtomicBool,
        mut progress: impl FnMut(u64, u64),
        options: Option<parallel::ParallelOptions>,
    ) -> Result<bool, String> {
        if options.is_none() || self.pos != 0 || self.base != 0 || !self.lines.buf.is_empty() {
            return self.scan(limit, stop, progress);
        }
        let before = self.locations.len();
        match parallel::scan(self, limit, options.unwrap(), stop, &mut progress) {
            Ok(_) => Ok(self.locations.len() != before),
            Err(error) => {
                if stop.load(Ordering::Relaxed) {
                    return Err(error);
                }
                let metadata = fs::metadata(&self.path).map_err(|_| error.clone())?;
                if self.replaced(&metadata) || metadata.len() < limit {
                    return Err(error);
                }
                let mut fresh = Self::new(&self.path, &self.source_id, self.generation)?;
                if fresh.identity != self.identity
                    || fresh.file.metadata().map_err(|e| e.to_string())?.len() < limit
                {
                    return Err(error);
                }
                fresh.live = self.live;
                *self = fresh;
                self.scan(limit, stop, progress)
            }
        }
    }

    pub(super) fn scan(
        &mut self,
        limit: u64,
        stop: &AtomicBool,
        mut progress: impl FnMut(u64, u64),
    ) -> Result<bool, String> {
        let filter = byte_filter();
        let before = self.locations.len();
        let context_before = self.context.len();
        let skills_before = self.skill_events_count;
        let mut chunk = vec![0u8; SCAN_CHUNK_BYTES];
        let mut ranges = Vec::new();
        let mut parsed = Vec::new();
        while self.pos < limit && !stop.load(Ordering::Relaxed) {
            let want = chunk.len().min((limit - self.pos) as usize);
            let n = self
                .file
                .read(&mut chunk[..want])
                .map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            self.pos += n as u64;
            ranges.clear();
            let (completed, consumed) = self.lines.push(&chunk[..n], &mut ranges);
            self.lines_read += completed as u64;
            for range in ranges.drain(..) {
                let bytes = &self.lines.buf[range.clone()];
                if valid_prefix(bytes) {
                    self.prefix = Some(bytes[..25].try_into().unwrap());
                    self.parser.last_t = Some(prefix_time(bytes));
                }
                if !pre_filter(bytes, filter) {
                    continue;
                }
                let line_start = self.base + range.start as u64;
                let raw_end =
                    range.end + usize::from(self.lines.buf.get(range.end) == Some(&b'\r')) + 1;
                let line_end = self.base + raw_end as u64;
                let raw_t = self.parser.last_t.unwrap_or(self.parser.fallback_t);
                let text = self.lines.text(range);
                parse_payload(
                    text.as_ref(),
                    raw_t,
                    patterns(),
                    &mut self.parser.scratch,
                    &mut parsed,
                );
                for mut event in parsed.drain(..) {
                    if self.live {
                        self.live_events.push(event.clone());
                    }
                    let t = self.clock.stamp(raw_t);
                    set_event_time(&mut event, t);
                    self.locations.push(EventLocation {
                        t,
                        start: line_start,
                        end: line_end,
                    });
                    self.feed(event);
                }
            }
            self.lines.compact(consumed);
            self.base += consumed as u64;
            progress(self.pos, self.lines_read);
        }
        self.version += u64::from(self.locations.len() != before);
        self.context_version += u64::from(
            self.context.len() != context_before || self.skill_events_count != skills_before,
        );
        Ok(self.locations.len() != before)
    }

    fn feed(&mut self, event: LogEvent) {
        self.deaths.feed(&event);
        match &event {
            LogEvent::DunEnter { t, dungeon_id } | LogEvent::EnterGuide { t, dungeon_id } => {
                self.anchors.push(Self::anchor(*t, Some(*dungeon_id), None))
            }
            LogEvent::DunInit { t, mode } => {
                self.anchors
                    .push(Self::anchor(*t, None, Some(mode.clone())))
            }
            LogEvent::HbEnter { t, boss_id, diff } => self.anchors.push(LogSessionAnchor {
                t: *t,
                kind: "hardboss".into(),
                dungeon_id: None,
                mode: None,
                boss: Some(*boss_id),
                diff: Some(*diff),
                floor_id: None,
                level: None,
            }),
            LogEvent::SoloFloor { t, floor_id, level } => {
                self.solo_anchor(*t, Some(*floor_id), Some(*level), None)
            }
            LogEvent::SoloInit { t, dungeon_id } => {
                self.solo_anchor(*t, None, None, Some(*dungeon_id))
            }
            LogEvent::Settle {
                t,
                dungeon_id,
                win,
                player_time,
                ..
            } => self.settles.push(SettleIndex {
                t: *t,
                dungeon_id: *dungeon_id,
                win: *win,
                player_time: *player_time,
                elapsed: None,
            }),
            LogEvent::Finish {
                t,
                dungeon_id,
                ok,
                player_time,
                game_time,
            } => self.settles.push(SettleIndex {
                t: *t,
                dungeon_id: *dungeon_id,
                win: *ok,
                player_time: *player_time,
                elapsed: *game_time,
            }),
            LogEvent::Skill {
                t, eid, skill_id, ..
            } => {
                self.skill_events_count += 1;
                let order = self.locations.len();
                let bucket = self
                    .skills
                    .entry((*eid, *skill_id))
                    .or_insert((0, *t, order));
                bucket.0 += 1;
                if *t < bucket.1 {
                    bucket.1 = *t;
                    bucket.2 = order;
                }
            }
            _ => {}
        }
        if matches!(
            event,
            LogEvent::DunEnter { .. }
                | LogEvent::EnterGuide { .. }
                | LogEvent::DunInit { .. }
                | LogEvent::SoloFloor { .. }
                | LogEvent::SoloInit { .. }
                | LogEvent::Level { .. }
                | LogEvent::Map { .. }
                | LogEvent::Taskbar { .. }
                | LogEvent::HbEnter { .. }
                | LogEvent::Region { .. }
                | LogEvent::EidInit { .. }
                | LogEvent::PanelSkill { .. }
                | LogEvent::SlotSet { .. }
                | LogEvent::SlotName { .. }
                | LogEvent::SlotEn { .. }
                | LogEvent::SlotText { .. }
        ) {
            self.context.push(event);
        }
    }

    fn anchor(t: f64, dungeon_id: Option<i64>, mode: Option<String>) -> LogSessionAnchor {
        LogSessionAnchor {
            t,
            kind: "dungeon".into(),
            dungeon_id,
            mode,
            boss: None,
            diff: None,
            floor_id: None,
            level: None,
        }
    }

    fn solo_anchor(
        &mut self,
        t: f64,
        floor_id: Option<i64>,
        level: Option<i64>,
        dungeon_id: Option<i64>,
    ) {
        let last = self
            .anchors
            .iter_mut()
            .rev()
            .find(|a| a.mode.as_deref() == Some("SoloRaid"));
        if let Some(a) = last.filter(|a| (a.t - t).abs() < 0.5) {
            if floor_id.is_some() {
                a.floor_id = floor_id;
                a.level = level;
            }
            if dungeon_id.is_some() {
                a.dungeon_id = dungeon_id;
            }
        } else {
            let mut a = Self::anchor(t, dungeon_id, Some("SoloRaid".into()));
            a.floor_id = floor_id;
            a.level = level;
            self.anchors.push(a);
        }
    }

    pub(super) fn finish(&self) -> IndexedLog {
        let mut merged: HashMap<(i64, String), (u64, f64, usize)> = HashMap::new();
        for ((eid, skill_id), (count, t, order)) in &self.skills {
            let sid = skill_id.to_string();
            let pre: String = sid.chars().take(4).collect();
            let bucket = merged.entry((*eid, pre)).or_insert((0, *t, *order));
            bucket.0 += *count;
            if *t < bucket.1 {
                bucket.1 = *t;
                bucket.2 = *order;
            }
        }
        let mut skills: Vec<_> = merged.into_iter().collect();
        skills.sort_by(|a, b| a.1.1.total_cmp(&b.1.1).then(a.1.2.cmp(&b.1.2)));
        let context = LogAnalysisContext {
            events: self.context.clone(),
            skills: skills
                .into_iter()
                .map(|((eid, pre), (count, _, _))| LogSkillCount { eid, pre, count })
                .collect(),
        };
        IndexedLog {
            path: self.path.clone(),
            identity: self.identity,
            snapshot_size: self.pos,
            snapshot: LogIndexSnapshot {
                source_id: self.source_id.clone(),
                generation: self.generation,
                context_version: self.context_version,
                revision: self.version,
                sessions: self.sessions(),
                context,
                append_context: false,
                previous_context_version: None,
                previous_revision: None,
            },
            locations: self.locations.clone(),
        }
    }

    pub(super) fn replaced(&self, metadata: &fs::Metadata) -> bool {
        file_identity(metadata) != self.identity || metadata.len() < self.pos
    }

    fn sessions(&self) -> Vec<LogIndexedSession> {
        let kills = self.deaths.finalized();
        let finite = kills.iter().all(|k| k.t.is_finite())
            && self.anchors.iter().all(|a| a.t.is_finite())
            && self.settles.iter().all(|s| s.t.is_finite());
        if kills.is_empty() {
            return Vec::new();
        }
        let windows = EventWindows::new(&self.locations);
        let mut settlements = self.settles.clone();
        settlements.sort_by(|a, b| a.t.total_cmp(&b.t));
        let mut settles: Vec<SettleIndex> = Vec::new();
        for s in settlements {
            if let Some(prev) = settles.last_mut().filter(|p| {
                s.t - p.t < 25.0
                    && (s.dungeon_id == p.dungeon_id || s.dungeon_id <= 0 || p.dungeon_id <= 0)
            }) {
                if prev.player_time.unwrap_or(0.0) == 0.0 && s.player_time.unwrap_or(0.0) != 0.0 {
                    prev.player_time = s.player_time;
                }
                if prev.elapsed.unwrap_or(0.0) == 0.0 && s.elapsed.unwrap_or(0.0) != 0.0 {
                    prev.elapsed = s.elapsed;
                }
            } else {
                settles.push(s);
            }
        }
        let mut anchors = self.anchors.clone();
        let anchor_rank = |a: &LogSessionAnchor| {
            if a.kind == "hardboss" {
                1
            } else if a.mode.as_deref() == Some("SoloRaid") {
                2
            } else {
                0
            }
        };
        anchors.sort_by(|a, b| {
            a.t.total_cmp(&b.t)
                .then(anchor_rank(a).cmp(&anchor_rank(b)))
        });
        let mut merged: Vec<LogSessionAnchor> = Vec::new();
        for a in anchors {
            if let Some(p) = merged
                .last_mut()
                .filter(|p| a.kind == "dungeon" && p.kind == "dungeon" && a.t - p.t < 30.0)
            {
                if a.dungeon_id.is_some() {
                    p.dungeon_id = a.dungeon_id;
                }
                if a.mode.is_some() {
                    p.mode = a.mode;
                }
                if a.floor_id.is_some() {
                    p.floor_id = a.floor_id;
                    p.level = a.level;
                }
            } else {
                merged.push(a);
            }
        }
        let mut used = HashSet::new();
        let mut start = kills[0].t;
        let mut sessions = Vec::new();
        for settle in &settles {
            if settle.t < start + 0.001 {
                continue;
            }
            let anchor = pick_anchor(&merged, &mut used, settle.t);
            let from = anchor.as_ref().map(|a| a.t).unwrap_or(start);
            let ks = if finite {
                let lo = kills.partition_point(|k| k.t < from - 0.001);
                let hi = kills.partition_point(|k| k.t <= settle.t + 0.001);
                kills.get(lo..hi).unwrap_or(&[]).to_vec()
            } else {
                kills
                    .iter()
                    .filter(|k| k.t >= from - 0.001 && k.t <= settle.t + 0.001)
                    .cloned()
                    .collect()
            };
            if !ks.is_empty() {
                sessions.push(self.make_session(
                    ks,
                    Some(settle),
                    anchor,
                    sessions.len(),
                    &windows,
                ));
            }
            start = settle.t;
        }
        if kills
            .iter()
            .filter(|k| k.t > start + 0.001)
            .any(|k| !is_summon(k))
        {
            let anchor = pick_anchor(&merged, &mut used, f64::INFINITY);
            let from = anchor.as_ref().map(|a| a.t).unwrap_or(start);
            let ks = if finite {
                let lo = kills.partition_point(|k| k.t < from - 0.001);
                kills[lo..].to_vec()
            } else {
                kills
                    .iter()
                    .filter(|k| k.t >= from - 0.001)
                    .cloned()
                    .collect()
            };
            if !ks.is_empty() {
                sessions.push(self.make_session(ks, None, anchor, sessions.len(), &windows));
            }
        }
        sessions
    }

    fn make_session(
        &self,
        kills: Vec<IndexedKill>,
        settle: Option<&SettleIndex>,
        anchor: Option<LogSessionAnchor>,
        index: usize,
        windows: &EventWindows,
    ) -> LogIndexedSession {
        let dungeon_id = if let Some(s) = settle {
            (s.dungeon_id > 0).then_some(s.dungeon_id)
        } else {
            anchor
                .as_ref()
                .and_then(|a| a.dungeon_id)
                .filter(|id| *id > 0)
        };
        let start = kills[0].t;
        let end = kills.last().unwrap().t;
        let enter_t = anchor.as_ref().map(|a| a.t).unwrap_or(start);
        let mut session = LogIndexedSession {
            session_id: format!("{}:{}", self.generation, index),
            index,
            version: 0,
            start,
            enter_t,
            end,
            settle_t: settle.map(|s| s.t),
            win: settle.map(|s| s.win),
            player_time: settle.and_then(|s| s.player_time),
            elapsed: settle.and_then(|s| s.elapsed).filter(|v| *v != 0.0),
            dungeon_id,
            raw_dungeon_id: settle.map(|s| s.dungeon_id),
            anchor,
            kills,
        };
        let mut fingerprint = 0xcbf29ce484222325u64;
        let mut hash_bytes = |bytes: &[u8]| {
            for byte in bytes {
                fingerprint = (fingerprint ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
            }
        };
        hash_bytes(&serde_json::to_vec(&session).expect("日志索引序列化必须有效"));
        hash_bytes(&serde_json::to_vec(&session.kills).expect("死亡索引序列化必须有效"));
        let from = session.enter_t.min(session.start) - 300.0;
        let to = session.settle_t.unwrap_or(session.end).max(session.end) + 20.0;
        let (window_hash, window_len) = windows.fingerprint(from, to);
        hash_bytes(&window_hash.to_le_bytes());
        hash_bytes(&window_len.to_le_bytes());
        session.version = fingerprint & ((1u64 << 53) - 1);
        session
    }
}

fn pick_anchor(
    anchors: &[LogSessionAnchor],
    used: &mut HashSet<usize>,
    t: f64,
) -> Option<LogSessionAnchor> {
    for (i, a) in anchors.iter().enumerate().rev() {
        if !used.contains(&i) && a.t <= t + 0.001 {
            used.insert(i);
            return Some(a.clone());
        }
    }
    None
}

fn is_summon(k: &IndexedKill) -> bool {
    if matches!(
        k.reason.as_deref(),
        Some("SummonMax" | "SummonRemove" | "SummonTimeLife" | "ClearSummons")
    ) {
        return true;
    }
    let kind = blueprint_kind(&k.bp).or_else(|| icon_kind(&k.bp));
    kind == Some(3)
        || (kind.unwrap_or(if k.bp.to_lowercase().contains("boss") {
            2
        } else {
            0
        }) == 0
            && k.bp.to_lowercase().contains("summon"))
}

fn icon_kind(bp: &str) -> Option<u8> {
    static SUFFIX: OnceLock<Regex> = OnceLock::new();
    static DIGITS: OnceLock<Regex> = OnceLock::new();
    let lower = bp.to_lowercase();
    let without_suffix = SUFFIX
        .get_or_init(|| Regex::new(r"_c[0-9]+$").unwrap())
        .replace(&lower, "");
    let normalized = DIGITS
        .get_or_init(|| Regex::new(r"([a-z])([0-9]+)").unwrap())
        .replace_all(&without_suffix, "${1}_${2}");
    let key = normalized
        .split('_')
        .filter(|p| !p.is_empty() && !p.bytes().all(|b| b.is_ascii_digit()))
        .collect::<Vec<_>>()
        .join("_");
    ICON_KINDS
        .iter()
        .find(|(icon, _)| key.contains(icon))
        .map(|(_, kind)| *kind)
}

include!("blueprint_kinds.rs");

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_path() -> std::path::PathBuf {
        static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let directory = std::env::current_dir()
            .unwrap()
            .join(".tmp/log-analysis-index-tests");
        fs::create_dir_all(&directory).unwrap();
        loop {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let path = directory.join(format!("dna-log-index-{}-{id}.log", std::process::id()));
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(file) => {
                    drop(file);
                    return path;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("无法创建独立日志测试夹具: {error}"),
            }
        }
    }

    fn scan_fixture(body: &str) -> (IndexScanner, std::path::PathBuf) {
        let path = fixture_path();
        fs::write(&path, body).unwrap();
        let mut scanner = IndexScanner::new(path.to_str().unwrap(), "test", 1).unwrap();
        scanner
            .scan(body.len() as u64, &AtomicBool::new(false), |_, _| {})
            .unwrap();
        (scanner, path)
    }

    #[test]
    fn parallel_fixture_paths_are_unique_and_reserved() {
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(16));
        let workers: Vec<_> = (0..16)
            .map(|_| {
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    (0..8).map(|_| fixture_path()).collect::<Vec<_>>()
                })
            })
            .collect();
        let paths: Vec<_> = workers
            .into_iter()
            .flat_map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(paths.iter().collect::<HashSet<_>>().len(), 128);
        for path in paths {
            assert!(fs::metadata(&path).unwrap().is_file());
            fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn clock_matches_event_epoch_and_small_jitter() {
        let mut clock = EventClock::default();
        assert_eq!(clock.stamp(100.0), 100.0);
        assert_eq!(clock.stamp(95.0), 95.0);
        assert_eq!(clock.stamp(1.0), 96.0);
        assert_eq!(clock.stamp(2.0), 97.0);
    }

    #[test]
    fn valid_timestamp_prefix_is_exact() {
        assert!(valid_prefix(b"[2026.11.23-14.12.45:000]x"));
        assert!(!valid_prefix(b"[2026.11.23-14.12.45:0a0]"));
    }

    #[test]
    fn irrelevant_timestamp_is_inherited_and_half_line_not_parsed() {
        let (scanner, path) = scan_fixture(
            "[2026.11.23-14.12.45:000] irrelevant\nMonster::RealOnDead BP_Test_C_1\n[2026.11.23-14.12.46:000] Monster::RealOnDead BP_Test_C_2\nMonster::RealOnDead BP_Test_C_3",
        );
        assert_eq!(scanner.deaths.kills.len(), 2);
        assert!(scanner.deaths.kills[0].t > 1e9);
        let detail = scanner.finish().detail("1:0").unwrap();
        assert_eq!(detail.kills.len(), 2);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn cancellation_does_not_read() {
        let path = fixture_path();
        fs::write(&path, "abc\n").unwrap();
        let mut s = IndexScanner::new(path.to_str().unwrap(), "cancel", 1).unwrap();
        s.scan(4, &AtomicBool::new(true), |_, _| {}).unwrap();
        assert_eq!(s.pos, 0);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn pooled_deaths_stay_globally_deduped() {
        let mut d = DeathIndex::default();
        d.feed(&LogEvent::Death {
            t: 10.0,
            bp: "BP_Test".into(),
            obj_id: 1,
            eid: 2,
            create_type: "".into(),
            creator_id: 0,
        });
        d.feed(&LogEvent::Death {
            t: 100.0,
            bp: "BP_Test".into(),
            obj_id: 1,
            eid: 2,
            create_type: "".into(),
            creator_id: 0,
        });
        d.feed(&LogEvent::DeathLoc {
            t: 101.0,
            x: 1.0,
            y: 2.0,
            z: 3.0,
        });
        let ks = d.finalized();
        assert_eq!(ks.len(), 1);
        assert_eq!(ks[0].t, 10.0);
        assert_eq!(ks[0].x, Some(1.0));
    }

    #[test]
    fn truncate_invalidates_detail() {
        let (s, path) = scan_fixture("[2026.11.23-14.12.45:000] Monster::RealOnDead BP_Test_C_1\n");
        let index = s.finish();
        fs::write(&path, "").unwrap();
        assert!(index.detail("1:0").is_err());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn settlement_and_anchor_merge_match_legacy_windows() {
        let (mut scanner, path) = scan_fixture("");
        for event in [
            LogEvent::DunEnter {
                t: 0.0,
                dungeon_id: 1,
            },
            LogEvent::DunInit {
                t: 20.0,
                mode: "TestMode".into(),
            },
            LogEvent::RealDead {
                t: 10.0,
                bp: "BP_Test".into(),
                obj_id: 1,
                dead_type: None,
            },
            LogEvent::RealDead {
                t: 20.0,
                bp: "BP_Test".into(),
                obj_id: 2,
                dead_type: None,
            },
            LogEvent::Settle {
                t: 30.0,
                dungeon_id: 1,
                win: true,
                player_time: None,
                game_time: None,
            },
            LogEvent::Settle {
                t: 40.0,
                dungeon_id: 1,
                win: true,
                player_time: Some(10.0),
                game_time: None,
            },
            LogEvent::DunEnter {
                t: 50.0,
                dungeon_id: 2,
            },
            LogEvent::RealDead {
                t: 60.0,
                bp: "BP_Test".into(),
                obj_id: 3,
                dead_type: None,
            },
            LogEvent::RealDead {
                t: 70.0,
                bp: "BP_Test".into(),
                obj_id: 4,
                dead_type: None,
            },
            LogEvent::Settle {
                t: 80.0,
                dungeon_id: 2,
                win: true,
                player_time: Some(20.0),
                game_time: None,
            },
            LogEvent::DunEnter {
                t: 90.0,
                dungeon_id: 3,
            },
            LogEvent::RealDead {
                t: 100.0,
                bp: "BP_Test".into(),
                obj_id: 5,
                dead_type: None,
            },
            LogEvent::RealDead {
                t: 101.0,
                bp: "BP_Test".into(),
                obj_id: 6,
                dead_type: None,
            },
        ] {
            scanner.feed(event);
        }
        let sessions = scanner.sessions();
        assert_eq!(sessions.len(), 3);
        assert_eq!(sessions[0].enter_t, 0.0);
        assert_eq!(sessions[0].settle_t, Some(30.0));
        assert_eq!(sessions[0].player_time, Some(10.0));
        assert_eq!(
            sessions[0].anchor.as_ref().unwrap().mode.as_deref(),
            Some("TestMode")
        );
        assert_eq!(sessions[2].settle_t, None);
        assert_eq!(sessions[2].dungeon_id, Some(3));
        assert_eq!(sessions[2].kills.len(), 2);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn summon_only_tail_does_not_create_a_session() {
        let (mut scanner, path) = scan_fixture("");
        scanner.feed(LogEvent::RealDead {
            t: 0.0,
            bp: "BP_Test".into(),
            obj_id: 1,
            dead_type: None,
        });
        scanner.feed(LogEvent::RealDead {
            t: 10.0,
            bp: "BP_10104_Liuming_Leaf".into(),
            obj_id: 2,
            dead_type: None,
        });
        assert!(scanner.sessions().is_empty());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn append_completes_half_line_without_replaying_old_events() {
        use std::io::Write;
        let body = "[2026.11.23-14.12.45:000] Monster::RealOnDead BP_Test_C_1\n[2026.11.23-14.12.46:000] Monster::RealOnDead BP_Test_C_2\n[2026.11.23-14.12.47:000] Monster::RealOnDead BP_Test_C_3";
        let (mut scanner, path) = scan_fixture(body);
        assert_eq!(scanner.deaths.kills.len(), 2);
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"\n").unwrap();
        drop(file);
        scanner.live = true;
        scanner
            .scan(body.len() as u64 + 1, &AtomicBool::new(false), |_, _| {})
            .unwrap();
        assert_eq!(scanner.deaths.kills.len(), 3);
        assert_eq!(scanner.live_events.len(), 1);
        assert_eq!(scanner.finish().detail("1:0").unwrap().kills.len(), 3);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn icon_prefix_classification_precedes_summon_heuristic() {
        assert_eq!(icon_kind("BP_Jt_Zhihui_ReviewSummon_C123"), Some(1));
        let (mut scanner, path) = scan_fixture("");
        scanner.feed(LogEvent::RealDead {
            t: 0.0,
            bp: "BP_Jt_Zhihui_ReviewSummon".into(),
            obj_id: 1,
            dead_type: None,
        });
        scanner.feed(LogEvent::RealDead {
            t: 1.0,
            bp: "BP_Jt_Zhihui_ReviewSummon".into(),
            obj_id: 2,
            dead_type: None,
        });
        assert_eq!(scanner.sessions().len(), 1);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn unrelated_live_hit_preserves_context_and_historical_versions() {
        use std::io::Write;
        let body = "[2026.11.23-14.12.00:000] Monster::RealOnDead BP_Test_C_1\n[2026.11.23-14.12.01:000] Monster::RealOnDead BP_Test_C_2\n[2026.11.23-14.12.02:000] OnDungeonFinish, DungeonId is 1, IsWin is true, PlayerTime is 2, GameTime is 2\n[2026.11.23-15.12.00:000] Monster::RealOnDead BP_Test_C_3\n[2026.11.23-15.12.01:000] Monster::RealOnDead BP_Test_C_4\n";
        let (mut scanner, path) = scan_fixture(body);
        let before = scanner.finish();
        assert_eq!(before.snapshot.sessions.len(), 2);
        let hit = "[2026.11.23-15.12.02:000] 打中位置：V(X=1, Y=2, Z=3)\n";
        let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(hit.as_bytes()).unwrap();
        drop(file);
        scanner
            .scan(
                (body.len() + hit.len()) as u64,
                &AtomicBool::new(false),
                |_, _| {},
            )
            .unwrap();
        let after = scanner.finish();
        assert!(after.snapshot.revision > before.snapshot.revision);
        assert_eq!(
            after.snapshot.context_version,
            before.snapshot.context_version
        );
        assert_eq!(
            after.snapshot.sessions[0].version,
            before.snapshot.sessions[0].version
        );
        assert_ne!(
            after.snapshot.sessions[1].version,
            before.snapshot.sessions[1].version
        );
        assert!(
            after
                .snapshot
                .sessions
                .iter()
                .all(|session| session.version <= (1u64 << 53) - 1)
        );
        fs::remove_file(path).unwrap();
    }
}
