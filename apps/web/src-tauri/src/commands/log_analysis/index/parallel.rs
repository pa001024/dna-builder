use super::*;
use std::collections::BTreeMap;
use std::sync::{
    atomic::AtomicUsize,
    mpsc::{Receiver, SyncSender, sync_channel},
};
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
pub(super) struct ParallelOptions {
    pub workers: usize,
    pub chunk_bytes: usize,
    pub window: usize,
    #[cfg(test)]
    pub slow_first_ms: u64,
}

impl ParallelOptions {
    pub(super) fn for_history(limit: u64) -> Option<Self> {
        let logical = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        let workers = worker_budget(logical);
        (limit >= LARGE_FILE_BYTES && workers > 1).then_some(Self {
            workers,
            chunk_bytes: 4 * 1024 * 1024,
            window: workers * 2,
            #[cfg(test)]
            slow_first_ms: 0,
        })
    }
}

fn worker_budget(logical: usize) -> usize {
    (logical / 2).clamp(1, 8)
}

#[derive(Default, Serialize)]
pub(super) struct ParallelStats {
    pub blocks: usize,
    pub rows: u64,
    pub reader_read_ms: f64,
    pub reader_frame_ms: f64,
    pub reader_credit_wait_ms: f64,
    pub reader_dispatch_wait_ms: f64,
    pub workers_parse_ms: f64,
    pub reducer_ms: f64,
    pub completion_wait_ms: f64,
    pub max_pending: usize,
    pub max_in_flight: usize,
    pub window: usize,
}

#[derive(Clone, Copy)]
struct Stamp {
    bytes: [u8; 25],
    action: Option<Option<f64>>,
}

struct Row {
    start: u64,
    end: u64,
    prefix: Option<Stamp>,
    own_t: Option<f64>,
    events: Vec<LogEvent>,
}

struct Work {
    seq: usize,
    generation: u64,
    buffer: Vec<u8>,
    begin: usize,
    end: usize,
    base: u64,
    origin: usize,
    first: bool,
    extra_skipped: u64,
}

struct Parsed {
    work: Work,
    lines: u64,
    rows: Vec<Row>,
    trailing: Option<Stamp>,
    parse_ms: f64,
}

struct ReaderEnd {
    pos: u64,
    tail: Vec<u8>,
    discarding: bool,
    first: bool,
    blocks: usize,
    read_ms: f64,
    frame_ms: f64,
    credit_wait_ms: f64,
    dispatch_wait_ms: f64,
}

enum Completion {
    Block(Parsed),
    End(Result<ReaderEnd, String>),
}

fn ms(timer: Instant) -> f64 {
    timer.elapsed().as_secs_f64() * 1000.0
}

fn stamp(bytes: [u8; 25], p: &Patterns, captures: &mut regex::CaptureLocations) -> Stamp {
    let text = std::str::from_utf8(&bytes).unwrap();
    let action =
        p.ts.captures_read(captures, text)
            .map(|_| parse_timestamp(text, captures));
    Stamp { bytes, action }
}

fn decode(
    work: Work,
    p: &Patterns,
    filter: &regex::bytes::Regex,
    options: ParallelOptions,
    stop: &AtomicBool,
    cancel: &AtomicBool,
) -> Result<Parsed, String> {
    let timer = Instant::now();
    #[cfg(not(test))]
    let _ = options;
    #[cfg(test)]
    if work.seq == 0 && options.slow_first_ms > 0 {
        std::thread::sleep(Duration::from_millis(options.slow_first_ms));
    }
    let mut captures = p.ts.capture_locations();
    let mut cursor = work.begin;
    let mut first = work.first;
    let mut prefix = None::<[u8; 25]>;
    let mut converted = None::<Stamp>;
    let mut rows = Vec::new();
    let mut lines = 0u64;
    for lf in memchr::memchr_iter(b'\n', &work.buffer[work.begin..work.end]) {
        if lines % 256 == 0 && (stop.load(Ordering::Relaxed) || cancel.load(Ordering::Relaxed)) {
            return Err("日志扫描已取消".into());
        }
        let lf = work.begin + lf;
        let mut end = lf;
        if end > cursor && work.buffer[end - 1] == b'\r' {
            end -= 1;
        }
        let mut start = cursor;
        cursor = lf + 1;
        lines += 1;
        if end - start > MAX_LINE_BYTES {
            first = false;
            continue;
        }
        if first {
            first = false;
            if work.buffer[start..end].starts_with(&[0xef, 0xbb, 0xbf]) {
                start += 3;
            }
        }
        let raw = &work.buffer[start..end];
        let own_prefix = valid_prefix(raw);
        if own_prefix {
            prefix = Some(raw[..25].try_into().unwrap());
        }
        if !filter.is_match(raw) {
            continue;
        }
        let current = prefix.map(|bytes| {
            if converted.is_none_or(|s| s.bytes != bytes) {
                converted = Some(stamp(bytes, p, &mut captures));
            }
            converted.unwrap()
        });
        let text = String::from_utf8_lossy(raw);
        let own_t = if own_prefix {
            current.and_then(|s| s.action.flatten())
        } else {
            p.ts.captures_read(&mut captures, &text)
                .and_then(|_| parse_timestamp(&text, &captures))
        };
        let events = parse_payload(&text, 0.0, p);
        rows.push(Row {
            start: work.base + (start - work.origin) as u64,
            end: work.base + (lf + 1 - work.origin) as u64,
            prefix: current,
            own_t,
            events,
        });
    }
    let trailing = prefix.map(|bytes| {
        if converted.is_none_or(|s| s.bytes != bytes) {
            converted = Some(stamp(bytes, p, &mut captures));
        }
        converted.unwrap()
    });
    Ok(Parsed {
        work,
        lines,
        rows,
        trailing,
        parse_ms: ms(timer),
    })
}

/// 顺序读取固定历史边界，只携带未完成的半行；完整块移交worker，按提交额度复用缓冲。
fn reader(
    mut file: File,
    limit: u64,
    generation: u64,
    options: ParallelOptions,
    free: Receiver<Vec<u8>>,
    tasks: Vec<SyncSender<Work>>,
    complete: &SyncSender<Completion>,
    stop: &AtomicBool,
    cancel: &AtomicBool,
    active: &AtomicUsize,
    peak: &AtomicUsize,
) -> Result<ReaderEnd, String> {
    let mut end = ReaderEnd {
        pos: 0,
        tail: Vec::new(),
        discarding: false,
        first: true,
        blocks: 0,
        read_ms: 0.0,
        frame_ms: 0.0,
        credit_wait_ms: 0.0,
        dispatch_wait_ms: 0.0,
    };
    while end.pos < limit {
        let waiting = Instant::now();
        let mut buffer = loop {
            if stop.load(Ordering::Relaxed) || cancel.load(Ordering::Relaxed) {
                return Err("parallel scan cancelled".into());
            }
            match free.recv_timeout(Duration::from_millis(10)) {
                Ok(buffer) => break buffer,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => return Err("parallel scan credit channel closed".into()),
            }
        };
        end.credit_wait_ms += ms(waiting);
        let work = loop {
            if stop.load(Ordering::Relaxed) || cancel.load(Ordering::Relaxed) {
                return Err("parallel scan cancelled".into());
            }
            let frame = Instant::now();
            let carried = end.tail.len();
            let base = end.pos - carried as u64;
            let origin = MAX_LINE_BYTES - carried;
            buffer[origin..MAX_LINE_BYTES].copy_from_slice(&end.tail);
            end.tail.clear();
            end.frame_ms += ms(frame);
            let read = Instant::now();
            let want = options.chunk_bytes.min((limit - end.pos) as usize);
            let n = file
                .read(&mut buffer[MAX_LINE_BYTES..MAX_LINE_BYTES + want])
                .map_err(|e| format!("parallel scan read: {e}"))?;
            end.read_ms += ms(read);
            if n == 0 {
                return Err("parallel scan file truncated before history limit".into());
            }
            let n = n.min(want);
            let frame = Instant::now();
            end.pos += n as u64;
            let used = MAX_LINE_BYTES + n;
            let mut begin = origin;
            if end.discarding {
                match memchr::memchr(b'\n', &buffer[origin..used]) {
                    Some(lf) => {
                        begin = origin + lf + 1;
                        end.discarding = false;
                        end.first = false;
                    }
                    None => {
                        end.frame_ms += ms(frame);
                        if end.pos == limit {
                            break None;
                        }
                        continue;
                    }
                }
            }
            let first = end.first;
            let mut extra_skipped = 0;
            let cut = memchr::memrchr(b'\n', &buffer[begin..used]).map(|i| begin + i + 1);
            let cut = match cut {
                Some(cut) => {
                    end.first = false;
                    if used - cut > MAX_LINE_BYTES {
                        end.discarding = true;
                        extra_skipped = 1;
                    } else {
                        end.tail.extend_from_slice(&buffer[cut..used]);
                    }
                    cut
                }
                None => {
                    if used - begin > MAX_LINE_BYTES {
                        end.discarding = true;
                        end.first = false;
                        extra_skipped = 1;
                    } else {
                        end.tail.extend_from_slice(&buffer[begin..used]);
                    }
                    if extra_skipped == 0 {
                        end.frame_ms += ms(frame);
                        if end.pos == limit {
                            break None;
                        }
                        continue;
                    }
                    begin
                }
            };
            end.frame_ms += ms(frame);
            break Some(Work {
                seq: end.blocks,
                generation,
                buffer,
                begin,
                end: cut,
                base,
                origin,
                first,
                extra_skipped,
            });
        };
        if let Some(work) = work {
            let current = active.fetch_add(1, Ordering::Relaxed) + 1;
            peak.fetch_max(current, Ordering::Relaxed);
            let timer = Instant::now();
            if work.begin == work.end {
                complete
                    .send(Completion::Block(Parsed {
                        work,
                        lines: 0,
                        rows: Vec::new(),
                        trailing: None,
                        parse_ms: 0.0,
                    }))
                    .map_err(|_| "parallel scan completion channel closed".to_string())?;
            } else {
                tasks[end.blocks % options.workers]
                    .send(work)
                    .map_err(|_| "parallel scan worker channel closed".to_string())?;
            }
            end.dispatch_wait_ms += ms(timer);
            end.blocks += 1;
        } else {
            break;
        }
    }
    Ok(end)
}

/// 固定历史边界，worker仅解码拥有的字节块，调用线程按原顺序提交并回收缓冲；退出前join全部线程。
pub(super) fn scan(
    scanner: &mut IndexScanner,
    limit: u64,
    options: ParallelOptions,
    stop: &AtomicBool,
    progress: &mut impl FnMut(u64, u64),
) -> Result<ParallelStats, String> {
    if options.workers == 0
        || options.workers > 8
        || (options.window < options.workers || options.window > 16)
        || options.chunk_bytes == 0
        || options.chunk_bytes > 16 * 1024 * 1024
    {
        return Err("invalid parallel scan worker/chunk/window configuration".into());
    }
    if scanner.pos != 0 || scanner.base != 0 || !scanner.lines.buf.is_empty() {
        return Err("parallel scan accepts fresh historical scan only".into());
    }
    let metadata = fs::metadata(&scanner.path).map_err(|e| e.to_string())?;
    if metadata.len() < limit {
        return Err("日志在历史扫描前被截断".into());
    }
    if stop.load(Ordering::Relaxed) {
        return Err("日志扫描已取消".into());
    }
    if scanner.replaced(&metadata) {
        return Err("parallel scan source already replaced".into());
    }
    let before = scanner.locations.len();
    let context_before = scanner.context.len();
    let skills_before = scanner.skill_events_count;
    static FILTER: OnceLock<regex::bytes::Regex> = OnceLock::new();
    let filter = FILTER.get_or_init(|| regex::bytes::Regex::new(PRE).unwrap());
    let file = scanner.file.try_clone().map_err(|e| e.to_string())?;
    let generation = scanner.generation;
    let cancel = AtomicBool::new(false);
    let active = AtomicUsize::new(0);
    let peak = AtomicUsize::new(0);
    let (credits, free) = sync_channel(options.window);
    for _ in 0..options.window {
        let mut buffer = Vec::new();
        buffer
            .try_reserve_exact(options.chunk_bytes + MAX_LINE_BYTES)
            .map_err(|e| e.to_string())?;
        buffer.resize(options.chunk_bytes + MAX_LINE_BYTES, 0);
        credits.send(buffer).map_err(|e| e.to_string())?;
    }
    let (complete, results) = sync_channel(options.window + 1);
    let mut stats = ParallelStats {
        window: options.window,
        ..Default::default()
    };
    let mut expected = 0usize;
    let mut incoming = None::<Stamp>;
    let mut pending = BTreeMap::new();
    let mut end = None;
    let mut error = None;
    std::thread::scope(|scope| -> Result<(), String> {
        let mut tasks = Vec::new();
        let mut handles = Vec::new();
        for _ in 0..options.workers {
            let (sender, receiver) = sync_channel::<Work>(2);
            tasks.push(sender);
            let complete = complete.clone();
            let p = patterns().clone();
            let filter = filter.clone();
            let cancel_ref = &cancel;
            handles.push(
                std::thread::Builder::new()
                    .name("log-parse".into())
                    .spawn_scoped(scope, move || {
                        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            for work in receiver {
                                match decode(work, &p, &filter, options, stop, cancel_ref) {
                                    Ok(parsed) => {
                                        if complete.send(Completion::Block(parsed)).is_err() {
                                            break;
                                        }
                                    }
                                    Err(e) => {
                                        cancel_ref.store(true, Ordering::Relaxed);
                                        let _ = complete.send(Completion::End(Err(e)));
                                        break;
                                    }
                                }
                            }
                        }));
                        if result.is_err() {
                            cancel_ref.store(true, Ordering::Relaxed);
                            let _ = complete.send(Completion::End(Err("日志解析线程异常".into())));
                        }
                    })
                    .map_err(|e| e.to_string())?,
            );
        }
        let done = complete.clone();
        let cancel_ref = &cancel;
        let active_ref = &active;
        let peak_ref = &peak;
        handles.push(
            std::thread::Builder::new()
                .name("log-read".into())
                .spawn_scoped(scope, move || {
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        reader(
                            file, limit, generation, options, free, tasks, &done, stop, cancel_ref,
                            active_ref, peak_ref,
                        )
                    }))
                    .unwrap_or_else(|_| {
                        cancel_ref.store(true, Ordering::Relaxed);
                        Err("日志读取线程异常".into())
                    });
                    let _ = done.send(Completion::End(result));
                })
                .map_err(|e| e.to_string())?,
        );
        drop(complete);
        loop {
            let timer = Instant::now();
            if stop.load(Ordering::Relaxed) {
                cancel.store(true, Ordering::Relaxed);
                error = Some("日志扫描已取消".into());
            }
            let result = results.recv_timeout(Duration::from_millis(10));
            stats.completion_wait_ms += ms(timer);
            let result = match result {
                Ok(result) => result,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => break,
            };
            match result {
                Completion::End(result) => match result {
                    Ok(value) => end = Some(value),
                    Err(e) => {
                        error = Some(e);
                        cancel.store(true, Ordering::Relaxed);
                    }
                },
                Completion::Block(block) => {
                    if block.work.generation != generation
                        || block.work.seq < expected
                        || pending.contains_key(&block.work.seq)
                    {
                        error = Some("parallel scan generation/sequence mismatch".into());
                        cancel.store(true, Ordering::Relaxed);
                    }
                    pending.insert(block.work.seq, block);
                    stats.max_pending = stats.max_pending.max(pending.len());
                    while let Some(block) = pending.remove(&expected) {
                        let reducer = Instant::now();
                        if error.is_none() && !stop.load(Ordering::Relaxed) {
                            scanner.lines_read += block.lines + block.work.extra_skipped;
                            stats.rows += block.rows.len() as u64;
                            stats.workers_parse_ms += block.parse_ms;
                            for row in block.rows {
                                let prefix = row.prefix.or(incoming);
                                if let Some(prefix) = prefix {
                                    scanner.prefix = Some(prefix.bytes);
                                    if let Some(t) = prefix.action {
                                        scanner.parser.last_t = t;
                                    }
                                }
                                if let Some(t) = row.own_t {
                                    scanner.parser.last_t = Some(t);
                                }
                                let raw_t =
                                    scanner.parser.last_t.unwrap_or(scanner.parser.fallback_t);
                                for mut event in row.events {
                                    set_event_time(&mut event, raw_t);
                                    if scanner.live {
                                        scanner.live_events.push(event.clone());
                                    }
                                    let t = scanner.clock.stamp(raw_t);
                                    set_event_time(&mut event, t);
                                    scanner.locations.push(EventLocation {
                                        t,
                                        raw_t,
                                        start: row.start,
                                        end: row.end,
                                    });
                                    scanner.feed(event);
                                }
                            }
                            if let Some(trailing) = block.trailing {
                                incoming = Some(trailing);
                                scanner.prefix = Some(trailing.bytes);
                            }
                            progress(
                                block.work.base + (block.work.end - block.work.origin) as u64,
                                scanner.lines_read,
                            );
                        } else if error.is_none() {
                            error = Some("parallel scan cancelled".into());
                            cancel.store(true, Ordering::Relaxed);
                        }
                        stats.reducer_ms += ms(reducer);
                        stats.blocks += 1;
                        expected += 1;
                        active.fetch_sub(1, Ordering::Relaxed);
                        let _ = credits.send(block.work.buffer);
                    }
                }
            }
        }
        for handle in handles {
            if handle.join().is_err() {
                error = Some("parallel scan thread panicked".into());
            }
        }
        Ok(())
    })?;
    if stop.load(Ordering::Relaxed) {
        return Err("日志扫描已取消".into());
    }
    if let Some(error) = error {
        return Err(error);
    }
    let end = end.ok_or_else(|| "parallel scan reader did not report completion".to_string())?;
    if expected != end.blocks || !pending.is_empty() {
        return Err("parallel scan did not commit every dispatched block".into());
    }
    scanner.pos = end.pos;
    scanner.base = end.pos - end.tail.len() as u64;
    scanner.lines.buf = end.tail;
    scanner.lines.discarding = end.discarding;
    scanner.lines.first = end.first;
    scanner.version += u64::from(scanner.locations.len() != before);
    scanner.context_version += u64::from(
        scanner.context.len() != context_before || scanner.skill_events_count != skills_before,
    );
    scanner
        .file
        .seek(SeekFrom::Start(scanner.pos))
        .map_err(|e| e.to_string())?;
    if scanner.replaced(&fs::metadata(&scanner.path).map_err(|e| e.to_string())?)
        || scanner.pos < limit
    {
        return Err("日志在扫描期间被替换或截断".into());
    }
    progress(scanner.pos, scanner.lines_read);
    stats.reader_read_ms = end.read_ms;
    stats.reader_frame_ms = end.frame_ms;
    stats.reader_credit_wait_ms = end.credit_wait_ms;
    stats.reader_dispatch_wait_ms = end.dispatch_wait_ms;
    stats.max_in_flight = peak.load(Ordering::Relaxed);
    if stats.max_in_flight > options.window {
        return Err("parallel scan exceeded in-flight budget".into());
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    static SERIAL: AtomicUsize = AtomicUsize::new(0);

    struct Fixture(String);
    impl Fixture {
        fn new(bytes: &[u8]) -> Self {
            let folder = std::env::var("PROTO_TMP")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|_| {
                    std::env::current_dir()
                        .unwrap()
                        .join(".tmp/log-analysis-tests")
                });
            fs::create_dir_all(&folder).unwrap();
            let path = folder.join(format!(
                "parallel-{}-{}.log",
                std::process::id(),
                SERIAL.fetch_add(1, Ordering::Relaxed)
            ));
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .unwrap()
                .write_all(bytes)
                .unwrap();
            Self(path.to_string_lossy().into_owned())
        }
        fn append(&self, bytes: &[u8]) {
            fs::OpenOptions::new()
                .append(true)
                .open(&self.0)
                .unwrap()
                .write_all(bytes)
                .unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }
    fn options(workers: usize, chunk: usize) -> ParallelOptions {
        ParallelOptions {
            workers,
            chunk_bytes: chunk,
            window: workers * 2,
            slow_first_ms: 0,
        }
    }
    fn state(s: &IndexScanner) -> Vec<u8> {
        serde_json::to_vec(&(
            s.pos,
            s.base,
            s.lines_read,
            &s.lines.buf,
            s.lines.first,
            s.lines.discarding,
            s.prefix,
            s.parser.last_t,
            s.clock.last_raw,
            s.clock.last_t,
            s.clock.offset,
            s.version,
            s.context_version,
        ))
        .unwrap()
    }
    fn equal(a: &IndexScanner, b: &IndexScanner) {
        assert_eq!(
            serde_json::to_vec(&a.finish().snapshot).unwrap(),
            serde_json::to_vec(&b.finish().snapshot).unwrap()
        );
        assert_eq!(
            serde_json::to_vec(&a.live_events).unwrap(),
            serde_json::to_vec(&b.live_events).unwrap()
        );
        let locations = |s: &IndexScanner| {
            s.locations
                .iter()
                .map(|l| (l.t, l.raw_t, l.start, l.end))
                .collect::<Vec<_>>()
        };
        assert_eq!(locations(a), locations(b));
        assert_eq!(state(a), state(b));
    }
    fn compare(
        bytes: &[u8],
        chunk: usize,
        workers: usize,
    ) -> (Fixture, IndexScanner, IndexScanner) {
        let f = Fixture::new(bytes);
        let mut a = IndexScanner::new(&f.0, "test", 1).unwrap();
        let mut b = IndexScanner::new(&f.0, "test", 1).unwrap();
        a.live = true;
        b.live = true;
        a.scan(bytes.len() as u64, &AtomicBool::new(false), |_, _| {})
            .unwrap();
        scan(
            &mut b,
            bytes.len() as u64,
            options(workers, chunk),
            &AtomicBool::new(false),
            &mut |_, _| {},
        )
        .unwrap();
        equal(&a, &b);
        (f, a, b)
    }
    fn header(ms: u32, body: &str) -> String {
        format!("[2026.11.23-14.12.45:{ms:03}] {body}\n")
    }
    const DEATH: &str = "MonsterDeadAnimationEnd. Monster BP_Boss_Kuxiu_C_123 Eid 2 CreateType is StaticCreator CreatorId is 1001.";
    const SKILL: &str = "ACharacterBase::Start RealUseSkill,Eid:2,SkillI:123456,LocalRole:1";

    #[test]
    fn hardware_budget_and_small_file_fallback() {
        assert_eq!([1, 2, 4, 8, 16, 64].map(worker_budget), [1, 1, 2, 4, 8, 8]);
        assert!(ParallelOptions::for_history(LARGE_FILE_BYTES - 1).is_none());
        let f = Fixture::new(header(1, DEATH).as_bytes());
        let mut a = IndexScanner::new(&f.0, "test", 1).unwrap();
        let mut b = IndexScanner::new(&f.0, "test", 1).unwrap();
        let limit = fs::metadata(&f.0).unwrap().len();
        a.scan(limit, &AtomicBool::new(false), |_, _| {}).unwrap();
        b.scan_history(limit, &AtomicBool::new(false), |_, _| {})
            .unwrap();
        equal(&a, &b);
    }

    #[test]
    fn unavailable_parallel_path_falls_back_without_changing_result() {
        let f = Fixture::new(header(1, DEATH).as_bytes());
        let limit = fs::metadata(&f.0).unwrap().len();
        let mut a = IndexScanner::new(&f.0, "test", 1).unwrap();
        let mut b = IndexScanner::new(&f.0, "test", 1).unwrap();
        a.live = true;
        b.live = true;
        a.scan(limit, &AtomicBool::new(false), |_, _| {}).unwrap();
        b.scan_history_with(
            limit,
            &AtomicBool::new(false),
            |_, _| {},
            Some(options(0, 64)),
        )
        .unwrap();
        equal(&a, &b);
    }
    #[test]
    fn bom_crlf_unicode_invalid_utf8_one_byte_chunks() {
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend(header(1, DEATH).replace('\n', "\r\n").as_bytes());
        bytes.extend(header(2, "预加载副本战斗资源，UnitId：123 加载数量：4").as_bytes());
        bytes.extend(b"\xff\xfe");
        bytes.extend(header(3, SKILL).as_bytes());
        compare(&bytes, 1, 2);
    }
    #[test]
    fn irrelevant_prefix_zero_candidates_and_clock_rollover() {
        let bytes = format!(
            "{}{}\n{}RiftComponent:unknown\n[2026.11.23-14.10.00:000] {SKILL}\n[2026.13.45-29.80.80:999] {SKILL}\n{SKILL}\n",
            header(1, "irrelevant"),
            SKILL,
            header(2, "irrelevant")
        );
        for chunk in [7, 31, 64, 127] {
            compare(bytes.as_bytes(), chunk, 4);
        }
    }
    #[test]
    fn death_association_and_branch_priority_across_blocks() {
        let bytes = format!(
            "{}{}{}{}",
            header(
                1,
                "Monster BP_Boss_Kuxiu_C_123 PlayDeadAnimation. DeathReason is TestReason"
            ),
            header(
                2,
                "PlayDeadAnimation. Monster BP_Boss_Kuxiu_C_123 Eid 2 CreateType is StaticCreator CreatorId is 1001."
            ),
            header(3, DEATH),
            header(4, &format!("RiftComponent:OnRiftTotalReached {SKILL}"))
        );
        compare(bytes.as_bytes(), 29, 4);
    }
    #[test]
    fn oversized_complete_incomplete_lines_and_counters() {
        for length in [
            MAX_LINE_BYTES - 1,
            MAX_LINE_BYTES,
            MAX_LINE_BYTES + 1,
            MAX_LINE_BYTES * 2 + 9,
        ] {
            let mut bytes = header(1, DEATH).into_bytes();
            bytes.extend(vec![b'x'; length]);
            bytes.push(b'\n');
            bytes.extend(header(2, SKILL).as_bytes());
            bytes.extend(vec![b'x'; length]);
            compare(&bytes, 4096, 2);
        }
    }
    #[test]
    fn eof_then_original_live_scan_and_fixed_history_limit() {
        let bytes = format!(
            "{}[2026.11.23-14.12.45:002] ACharacterBase::Start ",
            header(1, DEATH)
        );
        let (f, mut a, mut b) = compare(bytes.as_bytes(), 64, 4);
        f.append(b"RealUseSkill,Eid:2,SkillI:123456,LocalRole:1\n");
        let limit = fs::metadata(&f.0).unwrap().len();
        a.scan(limit, &AtomicBool::new(false), |_, _| {}).unwrap();
        b.scan_history(limit, &AtomicBool::new(false), |_, _| {})
            .unwrap();
        equal(&a, &b);
        let f = Fixture::new(format!("{}{}", header(1, DEATH), header(2, SKILL)).as_bytes());
        let mut s = IndexScanner::new(&f.0, "test", 2).unwrap();
        let frozen = header(1, DEATH).len() as u64;
        scan(
            &mut s,
            frozen,
            options(2, 13),
            &AtomicBool::new(false),
            &mut |_, _| {},
        )
        .unwrap();
        assert_eq!(s.pos, frozen);
        assert_eq!(s.locations.len(), 1);
        s.scan(
            fs::metadata(&f.0).unwrap().len(),
            &AtomicBool::new(false),
            |_, _| {},
        )
        .unwrap();
        assert_eq!(s.locations.len(), 2);
    }
    #[test]
    fn oversized_tail_then_live_newline() {
        let mut bytes = header(1, DEATH).into_bytes();
        bytes.extend(vec![b'x'; MAX_LINE_BYTES + 9]);
        let (f, mut a, mut b) = compare(&bytes, 4096, 2);
        f.append(format!("\n{}", header(2, SKILL)).as_bytes());
        let limit = fs::metadata(&f.0).unwrap().len();
        a.scan(limit, &AtomicBool::new(false), |_, _| {}).unwrap();
        b.scan(limit, &AtomicBool::new(false), |_, _| {}).unwrap();
        equal(&a, &b);
    }
    #[test]
    fn bounded_reorder_and_committed_progress() {
        let bytes = (0..200).map(|i| header(i, SKILL)).collect::<String>();
        let f = Fixture::new(bytes.as_bytes());
        let mut s = IndexScanner::new(&f.0, "test", 1).unwrap();
        let mut config = options(4, 64);
        config.window = 4;
        config.slow_first_ms = 25;
        let mut progress = Vec::new();
        let stats = scan(
            &mut s,
            bytes.len() as u64,
            config,
            &AtomicBool::new(false),
            &mut |b, l| progress.push((b, l)),
        )
        .unwrap();
        assert!(stats.max_in_flight <= 4 && stats.max_pending <= 4 && stats.max_pending >= 2);
        assert!(
            progress
                .windows(2)
                .all(|v| v[0].0 <= v[1].0 && v[0].1 <= v[1].1)
        );
        assert_eq!(progress.last(), Some(&(bytes.len() as u64, 200)));
    }
    #[test]
    fn cancellation_before_and_during_scan_then_new_generation() {
        let f = Fixture::new(
            (0..4000)
                .map(|i| header(i % 1000, SKILL))
                .collect::<String>()
                .as_bytes(),
        );
        let limit = fs::metadata(&f.0).unwrap().len();
        let mut s = IndexScanner::new(&f.0, "test", 1).unwrap();
        let stop = AtomicBool::new(true);
        assert!(scan(&mut s, limit, options(2, 64), &stop, &mut |_, _| {}).is_err());
        assert_eq!(s.locations.len(), 0);
        stop.store(false, Ordering::Relaxed);
        assert!(
            scan(&mut s, limit, options(2, 64), &stop, &mut |_, _| stop
                .store(true, Ordering::Relaxed))
            .is_err()
        );
        let mut fresh = IndexScanner::new(&f.0, "test", 2).unwrap();
        fresh
            .scan(limit, &AtomicBool::new(false), |_, _| {})
            .unwrap();
        assert_eq!(fresh.generation, 2);
        assert_eq!(fresh.locations.len(), 4000);
    }
    #[test]
    fn truncate_or_replace_during_scan_rejects_result() {
        for replace in [false, true] {
            let f = Fixture::new(
                (0..200)
                    .map(|i| header(i, SKILL))
                    .collect::<String>()
                    .as_bytes(),
            );
            let limit = fs::metadata(&f.0).unwrap().len();
            let mut s = IndexScanner::new(&f.0, "test", 1).unwrap();
            let mut changed = false;
            let moved = format!("{}.old", f.0);
            let result = scan(
                &mut s,
                limit,
                options(2, 64),
                &AtomicBool::new(false),
                &mut |_, _| {
                    if !changed {
                        changed = true;
                        if replace {
                            fs::rename(&f.0, &moved).unwrap();
                        }
                        fs::write(&f.0, "").unwrap();
                    }
                },
            );
            assert!(result.is_err());
            drop(s);
            if replace {
                fs::remove_file(moved).unwrap();
            }
        }
    }
    #[test]
    fn full_detail_and_last_three_contract_match() {
        let bytes = (0..6).map(|i| format!("[2026.11.23-14.{:02}.00:000] Monster::RealOnDead BP_Test_C_{}\n[2026.11.23-14.{:02}.01:000] OnDungeonFinish, DungeonId is 1, IsWin is true, PlayerTime is 1, GameTime is 1\n", i, i, i)).collect::<String>();
        let (_f, a, b) = compare(bytes.as_bytes(), 17, 4);
        let a = a.finish();
        let b = b.finish();
        assert_eq!(b.snapshot.sessions.len(), 6);
        for session in &b.snapshot.sessions {
            assert_eq!(
                serde_json::to_vec(&a.detail(&session.session_id).unwrap()).unwrap(),
                serde_json::to_vec(&b.detail(&session.session_id).unwrap()).unwrap()
            );
        }
        assert_eq!(
            b.snapshot.sessions[3..]
                .iter()
                .map(|s| s.index)
                .collect::<Vec<_>>(),
            [3, 4, 5]
        );
    }
}
