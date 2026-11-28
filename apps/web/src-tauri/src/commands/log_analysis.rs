//! 实时日志分析：独立线程 tail `EM.log`，按行解析为结构化事件并分包上报前端。
//! 解析口径逐字对照 `.tmp/log-analysis/oracle/emlog.cjs`，接口契约见 `.docs/log-analysis/ARCHITECTURE.md` 第 3 节。

use std::{
    borrow::Cow,
    fs::{self, File},
    io::{ErrorKind, Read, Seek, SeekFrom},
    mem,
    ops::Range,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use regex::Regex;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

mod index;
use index::{
    IndexScanner, IndexedLog, LARGE_FILE_BYTES, LogIndexSnapshot, LogSessionDetail, byte_filter,
};

const EVENT_BATCH: &str = "log-analysis://batch";
const EVENT_STATUS: &str = "log-analysis://status";
const EVENT_LIFECYCLE: &str = "log-analysis://lifecycle";
const EVENT_INDEX: &str = "log-analysis://index";
const EVENT_DETAIL: &str = "log-analysis://detail";

const POLL_INTERVAL: Duration = Duration::from_millis(200);
const FLUSH_INTERVAL: Duration = Duration::from_millis(250);
const STATUS_INTERVAL: Duration = Duration::from_secs(1);
const STOP_WAIT: Duration = Duration::from_millis(100);
const MISSING_TOLERANCE: Duration = Duration::from_secs(5);
const MAX_BATCH_EVENTS: usize = 512;
const MAX_LINE_BYTES: usize = 1024 * 1024;
const READ_CHUNK_BYTES: usize = 64 * 1024;

/* ---------- 对外数据结构 ---------- */

/// `log_analysis_start` 的返回信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogAnalysisStartInfo {
    pub source_id: String,
    pub generation: u64,
    pub mode: String,
    pub path: String,
    pub file_size: u64,
    pub from_start: bool,
    pub started_at: f64,
}

/// 监听会话状态（status 事件载荷同名结构）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogAnalysisStatus {
    pub source_id: String,
    pub generation: u64,
    pub mode: String,
    pub phase: String,
    pub running: bool,
    pub path: Option<String>,
    pub bytes_read: u64,
    pub lines_read: u64,
    pub file_size: u64,
    pub started_at: Option<f64>,
    pub error: Option<String>,
}

impl LogAnalysisStatus {
    fn idle() -> Self {
        Self {
            source_id: String::new(),
            generation: 0,
            mode: "full".into(),
            phase: "live".into(),
            running: false,
            path: None,
            bytes_read: 0,
            lines_read: 0,
            file_size: 0,
            started_at: None,
            error: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LifecyclePayload {
    source_id: String,
    generation: u64,
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LogBatch {
    source_id: String,
    generation: u64,
    historical: bool,
    seq: u64,
    events: Vec<LogEvent>,
    bytes_read: u64,
    lines_read: u64,
    file_size: u64,
    eof: bool,
}

struct HistoryBoundary {
    initial_size: u64,
}

impl HistoryBoundary {
    fn new(initial_size: u64) -> Self {
        Self { initial_size }
    }
    fn reset(&mut self) {
        self.initial_size = 0;
    }
    fn contains(&self, pos: u64) -> bool {
        pos <= self.initial_size
    }
}

/// 结构化日志事件：`k` 为判别标签，字段一律 camelCase。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "k", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum LogEvent {
    Cmd {
        t: f64,
        line: String,
    },
    Diag {
        t: f64,
        enable: bool,
        force: bool,
        effective: bool,
    },
    DunEnter {
        t: f64,
        dungeon_id: i64,
    },
    EnterGuide {
        t: f64,
        dungeon_id: i64,
    },
    DunInit {
        t: f64,
        mode: String,
    },
    SoloFloor {
        t: f64,
        floor_id: i64,
        level: i64,
    },
    SoloInit {
        t: f64,
        dungeon_id: i64,
    },
    Level {
        t: f64,
        level_id: String,
        package: String,
    },
    Map {
        t: f64,
        name: String,
    },
    Taskbar {
        t: f64,
        id: i64,
        status: String,
        name: String,
    },
    HbEnter {
        t: f64,
        boss_id: i64,
        diff: i64,
    },
    Region {
        t: f64,
        region_id: i64,
    },
    Vote {
        t: f64,
        battle_num: i64,
    },
    Preload {
        t: f64,
        unit_id: i64,
        count: i64,
    },
    UnitCreate {
        t: f64,
        eid: i64,
        unit_id: i64,
        unit_type: String,
        x: f64,
        y: f64,
        z: f64,
    },
    AiCreate {
        t: f64,
        unit_id: i64,
        eid: i64,
    },
    Spawn {
        t: f64,
        bp: String,
        obj_id: i64,
        model_id: i64,
    },
    Death {
        t: f64,
        bp: String,
        obj_id: i64,
        eid: i64,
        create_type: String,
        creator_id: i64,
    },
    DeathLoc {
        t: f64,
        x: f64,
        y: f64,
        z: f64,
    },
    RealDead {
        t: f64,
        bp: String,
        obj_id: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        dead_type: Option<i64>,
    },
    DeadDetail {
        t: f64,
        bp: String,
        obj_id: i64,
        eid: i64,
        create_type: String,
        creator_id: i64,
    },
    Reason {
        t: f64,
        bp: String,
        obj_id: i64,
        reason: String,
    },
    Alive {
        t: f64,
        unit_spawn_id: i64,
        total_need: i64,
        members_num: i64,
        expected_sum: i64,
        alive_sum: i64,
    },
    Quota {
        t: f64,
        unit_spawn_id: i64,
        need_before: i64,
        quota_left: i64,
        total_need: i64,
    },
    Team {
        t: f64,
        index: i64,
        unit_spawn_id: i64,
        team_locs: i64,
    },
    Mvp {
        t: f64,
        index: i64,
        name: String,
        damage: f64,
        score: f64,
    },
    MvpMeta {
        t: f64,
        score: f64,
        index: i64,
        name: String,
    },
    Factor {
        t: f64,
        value: f64,
    },
    Settle {
        t: f64,
        win: bool,
        player_time: Option<f64>,
        game_time: Option<f64>,
        dungeon_id: i64,
    },
    Finish {
        t: f64,
        dungeon_id: i64,
        ok: bool,
        player_time: Option<f64>,
        game_time: Option<f64>,
    },
    Reward {
        t: f64,
        json: String,
    },
    RewardRate {
        t: f64,
        kind: String,
        value: i64,
    },
    Hit {
        t: f64,
        x: f64,
        y: f64,
        z: f64,
        pawn: Option<String>,
    },
    EidInit {
        t: f64,
        bp: String,
        eid: i64,
    },
    Skill {
        t: f64,
        eid: i64,
        skill_id: i64,
        local_role: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        phase: Option<&'static str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        action: Option<&'static str>,
    },
    PanelSkill {
        t: f64,
        skill_id: i64,
    },
    SlotSet {
        t: f64,
        slot: String,
        bp: Option<String>,
    },
    SlotName {
        t: f64,
        key: String,
    },
    SlotEn {
        t: f64,
        code: String,
    },
    SlotText {
        t: f64,
        text: String,
    },
    RiftInit {
        t: f64,
    },
    RiftTimer {
        t: f64,
        total_time: i64,
    },
    RiftEnterRoom {
        t: f64,
        room_id: i64,
    },
    RiftSpawn {
        t: f64,
        room_id: i64,
        spawn_id: i64,
    },
    RiftClear {
        t: f64,
        room_id: i64,
    },
    RiftTotal {
        t: f64,
    },
    RiftBossPick {
        t: f64,
        unit_id: i64,
    },
    RiftBossActive {
        t: f64,
        eid: i64,
        unit_id: i64,
    },
    RiftBossDead {
        t: f64,
    },
}

fn set_event_time(event: &mut LogEvent, time: f64) {
    match event {
        LogEvent::Cmd { t, .. } => *t = time,
        LogEvent::Diag { t, .. } => *t = time,
        LogEvent::DunEnter { t, .. } => *t = time,
        LogEvent::EnterGuide { t, .. } => *t = time,
        LogEvent::DunInit { t, .. } => *t = time,
        LogEvent::SoloFloor { t, .. } => *t = time,
        LogEvent::SoloInit { t, .. } => *t = time,
        LogEvent::Level { t, .. } => *t = time,
        LogEvent::Map { t, .. } => *t = time,
        LogEvent::Taskbar { t, .. } => *t = time,
        LogEvent::HbEnter { t, .. } => *t = time,
        LogEvent::Region { t, .. } => *t = time,
        LogEvent::Vote { t, .. } => *t = time,
        LogEvent::Preload { t, .. } => *t = time,
        LogEvent::UnitCreate { t, .. } => *t = time,
        LogEvent::AiCreate { t, .. } => *t = time,
        LogEvent::Spawn { t, .. } => *t = time,
        LogEvent::Death { t, .. } => *t = time,
        LogEvent::DeathLoc { t, .. } => *t = time,
        LogEvent::RealDead { t, .. } => *t = time,
        LogEvent::DeadDetail { t, .. } => *t = time,
        LogEvent::Reason { t, .. } => *t = time,
        LogEvent::Alive { t, .. } => *t = time,
        LogEvent::Quota { t, .. } => *t = time,
        LogEvent::Team { t, .. } => *t = time,
        LogEvent::Mvp { t, .. } => *t = time,
        LogEvent::MvpMeta { t, .. } => *t = time,
        LogEvent::Factor { t, .. } => *t = time,
        LogEvent::Settle { t, .. } => *t = time,
        LogEvent::Finish { t, .. } => *t = time,
        LogEvent::Reward { t, .. } => *t = time,
        LogEvent::RewardRate { t, .. } => *t = time,
        LogEvent::Hit { t, .. } => *t = time,
        LogEvent::EidInit { t, .. } => *t = time,
        LogEvent::Skill { t, .. } => *t = time,
        LogEvent::PanelSkill { t, .. } => *t = time,
        LogEvent::SlotSet { t, .. } => *t = time,
        LogEvent::SlotName { t, .. } => *t = time,
        LogEvent::SlotEn { t, .. } => *t = time,
        LogEvent::SlotText { t, .. } => *t = time,
        LogEvent::RiftInit { t, .. } => *t = time,
        LogEvent::RiftTimer { t, .. } => *t = time,
        LogEvent::RiftEnterRoom { t, .. } => *t = time,
        LogEvent::RiftSpawn { t, .. } => *t = time,
        LogEvent::RiftClear { t, .. } => *t = time,
        LogEvent::RiftTotal { t, .. } => *t = time,
        LogEvent::RiftBossPick { t, .. } => *t = time,
        LogEvent::RiftBossActive { t, .. } => *t = time,
        LogEvent::RiftBossDead { t, .. } => *t = time,
    }
}

/* ---------- 正则表（逐字移植参考解析器） ---------- */

const PRE: &str = r"MonsterDeadAnimationEnd|Monster::RealOnDead|CurrentModelId is|EMMonsterSpawn|CreateAIUnit Type Monster|CreateUnitSuccess|CalculateMVP|OnDungeonFinish, DungeonId is|DungeonSettlement: OnLoaded|EnterDungeon callback|SystemGuide EnterDungeonEvent|InitDungeonComponent|SoloRaidComponent:Init|LevelId :|BattleNum =|预加载副本战斗资源|MapLevelName is|LogInit: Command Line|bEnableShippingLog|打中位置|PlayDeadAnimation|RealOnDungeonFinish|WBP_MainBar_C:Set|Character Name: BP_|ACharacterBase::Start RealUseSkill|RefreshRoleSkillButton|SendTaskbarDungeonStatus|LogTaskbarReward: DispatchJson:|OnRewardRateUpdate|OnEnterHardBoss|CurrentRegionId is|RiftComponent:";

#[derive(Clone)]
struct RiftPatterns {
    init: Regex,
    timer: Regex,
    enter: Regex,
    spawn: Regex,
    clear: Regex,
    total: Regex,
    boss_pick: Regex,
    boss_active: Regex,
    boss_dead: Regex,
}

#[derive(Clone)]
struct Patterns {
    death: Regex,
    death_lite: Regex,
    death_loc: Regex,
    real_dead: Regex,
    dead_detail: Regex,
    spawn: Regex,
    unit_create: Regex,
    ai_create: Regex,
    alive: Regex,
    quota: Regex,
    team: Regex,
    mvp: Regex,
    mvp_meta: Regex,
    factor: Regex,
    settle: Regex,
    settle_new: Regex,
    enter: Regex,
    enter_guide: Regex,
    init_dungeon: Regex,
    solo_floor: Regex,
    solo_init: Regex,
    level: Regex,
    dungeon_map: Regex,
    taskbar: Regex,
    reward: Regex,
    reward_rate: Regex,
    hb_enter: Regex,
    region_now: Regex,
    vote: Regex,
    preload: Regex,
    hit: Regex,
    cmd: Regex,
    diag: Regex,
    reason: Regex,
    set_name_slot: Regex,
    set_name_actor: Regex,
    slot_name: Regex,
    slot_en: Regex,
    slot_text: Regex,
    eid_init: Regex,
    skill: Regex,
    panel_skill: Regex,
    finish: Regex,
    rift: RiftPatterns,
}

impl Patterns {
    fn compile(source: &str) -> Regex {
        Regex::new(source).expect("日志解析正则必须可编译")
    }

    fn new() -> Self {
        Self {
            death: Self::compile(
                r"MonsterDeadAnimationEnd\. Monster (\S+?)_C_(\d+) Eid (-?\d+) CreateType is (\w*) CreatorId is (-?\d+)",
            ),
            death_lite: Self::compile(
                r"MonsterDeadAnimationEnd\. Monster (\S+?)_C_(\d+) Eid (-?\d+)",
            ),
            death_loc: Self::compile(
                r"MonsterDeadAnimationEnd\. DamageCauserLocation=X=(-?[\d.]+) Y=(-?[\d.]+) Z=(-?[\d.]+)",
            ),
            real_dead: Self::compile(r"Monster::RealOnDead\s+(BP_\S+?)_C_(\d+)(?:,\s*(-?\d+))?"),
            dead_detail: Self::compile(
                r"PlayDeadAnimation\. Monster (BP_\S+?)_C_(\d+) Eid (-?\d+) CreateType is (\w*) CreatorId is (-?\d+)",
            ),
            spawn: Self::compile(r"Monster (\S+?)_C_(\d+) CurrentModelId is (\d+)"),
            unit_create: Self::compile(
                r"CreateUnitSuccess\s+Eid:\s*(-?\d+)\s+UnitId:\s*(-?\d+)\s+UnitType:\s*(\w+)\s+Loc:\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)",
            ),
            ai_create: Self::compile(r"CreateAIUnit Type Monster, UnitId (\d+), Eid (-?\d+)"),
            alive: Self::compile(
                r"CalcTeamNeedSpawnMonsterInfos UnitSpawnId: (\d+) TotalNeed: (\d+) MembersNum: (\d+) ExpectedSum: (\d+) AliveSum: (\d+)",
            ),
            quota: Self::compile(
                r"配额对齐 UnitSpawnId: (\d+) NeedBeforeQuota: (\d+) QuotaLeft: (\d+) TotalNeed: (\d+)",
            ),
            team: Self::compile(r"SpawnNextTeam 刷第 (\d+) 队 UnitSpawnId: (\d+) TeamLocs: (\d+)"),
            mvp: Self::compile(
                r"CalculateMVP PlayerIndex:\s*(\d+)\s*PlayerName:\s*(.+?)\s*PlayerDamage:\s*(-?[\d.eE+]+)\s*PlayerScore:\s*(-?[\d.eE+]+)",
            ),
            mvp_meta: Self::compile(
                r"CalculateMVP MVPScore:\s*(-?[\d.eE+]+)\s*MVPIndex\s*(\d+)\s*MVPName\s*(\S+)",
            ),
            factor: Self::compile(r"CalculateMVP MVPFactor:\s*(-?[\d.eE+]+)"),
            settle: Self::compile(
                r"DungeonSettlement: OnLoaded.*?IsWin\s*(\w+).*?PlayerTime\s*([\d.]+|nil).*?DungeonId\s*(-?\d+)",
            ),
            settle_new: Self::compile(
                r"OnDungeonFinish, DungeonId is (\d+), IsWin is (\w+), PlayerTime is ([\d.]+|nil), GameTime is ([\d.]+|nil)",
            ),
            enter: Self::compile(r"EnterDungeon callback, Ret is (\d+), DungeonId is (\d+)"),
            enter_guide: Self::compile(r"SystemGuide EnterDungeonEvent DungeonId:\s*(\d+)"),
            init_dungeon: Self::compile(r"InitDungeonComponent 初始化成功！GameModeType: (\w+)"),
            solo_floor: Self::compile(r"SoloRaidComponent:Init FloorId\s+(\d+)\s+Level\s+(\d+)"),
            solo_init: Self::compile(r"SoloRaidComponent:Init!\s+(\d+)"),
            level: Self::compile(r"LevelId : (\w+), LevelPackage : (\S+)"),
            dungeon_map: Self::compile(r"MapLevelName is (\S+)"),
            taskbar: Self::compile(
                r"SendTaskbarDungeonStatus called: id=(\d+), status=(\w+), name=(.*?)\s*$",
            ),
            reward: Self::compile(r"LogTaskbarReward: DispatchJson: (\{.*\})\s*$"),
            reward_rate: Self::compile(r"OnRewardRateUpdate\s+(Bonus|Exp)\s+(-?\d+)"),
            hb_enter: Self::compile(r"OnEnterHardBoss\t(\d+)\t(\d+)"),
            region_now: Self::compile(r"CurrentRegionId is\t(\d+)"),
            vote: Self::compile(r"Vote::: BattleNum = (\d+)"),
            preload: Self::compile(r"预加载副本战斗资源，UnitId：(\d+)\s+加载数量：\s*(\d+)"),
            hit: Self::compile(
                r"打中位置：V\(X=(-?[\d.]+), Y=(-?[\d.]+), Z=(-?[\d.]+)\)(?:.*?Pawn名字：([^,\s]+))?",
            ),
            cmd: Self::compile(r"LogInit: Command Line: (.*)$"),
            diag: Self::compile(
                r"bEnableShippingLog (\w+), bForceEnableShippingLog (\w+), bEffectiveEnableShippingLog (\w+)",
            ),
            reason: Self::compile(
                r"Monster (\S+?)_C_(\d+) PlayDeadAnimation\. DeathReason is (\w+)",
            ),
            set_name_slot: Self::compile(r"WBP_MainBar_C:SetName\s+(\S+)"),
            set_name_actor: Self::compile(r"WBP_MainBar_C:SetName\s+\S+\s+.*?(BP_\w+)\s*$"),
            slot_name: Self::compile(r"WBP_MainBar_C:SetPhantomName NameKey\s+(\S+)"),
            slot_en: Self::compile(r"WBP_MainBar_C:SetPhantomName ContentEN\s+(\S+)"),
            slot_text: Self::compile(r"WBP_MainBar_C:SetPhantomName GetText\s+(.+?)\s*$"),
            eid_init: Self::compile(r"Character Name: (BP_\w+?) Init Success.*?Eid:\s*(\d+)"),
            skill: Self::compile(
                r"ACharacterBase::Start RealUseSkill,Eid:(\d+),SkillI:(\d+),LocalRole:(\d+)",
            ),
            panel_skill: Self::compile(r"RefreshRoleSkillButton\s+\d+\s+(\d+)"),
            finish: Self::compile(
                r"RealOnDungeonFinish\t(\d+)\t(\w+)(?:[\s\S]*?\t([\d.]+)\t([\d.]+))?\s*$",
            ),
            rift: RiftPatterns {
                init: Self::compile(r"RiftComponent:InitRiftBaseInfo 玩法开启"),
                timer: Self::compile(r"RiftComponent:StartRiftMainTimer.*?TotalTime\s+(\d+)"),
                enter: Self::compile(r"RiftComponent:EnterRoom 进入房间 RoomId\s+(\d+)"),
                spawn: Self::compile(
                    r"RiftComponent:ActiveRoomMonsterSpawn.*?RoomId\s+(\d+).*?SpawnId\s+(\d+)",
                ),
                clear: Self::compile(r"RiftComponent:OnRiftRoomReached 房间达标 RoomId\s+(\d+)"),
                total: Self::compile(r"RiftComponent:OnRiftTotalReached"),
                boss_pick: Self::compile(r"RiftComponent:RandomRiftBossUnitId.*?UnitId\s+(\d+)"),
                boss_active: Self::compile(
                    r"RiftComponent:OnStaticCreatorEvent 最终 Boss 静态点已激活.*?Eid\s+(-?\d+).*?UnitId\s+(\d+)",
                ),
                boss_dead: Self::compile(r"RiftComponent:OnRiftFinalBossDead"),
            },
        }
    }
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(Patterns::new)
}

/* ---------- 解析器 ---------- */

struct LogParser {
    /// 整份日志都没有时间戳时使用的兜底时刻（会话 startedAt）。
    fallback_t: f64,
    last_t: Option<f64>,
    scratch: ParseScratch,
}

impl LogParser {
    fn new(fallback_t: f64) -> Self {
        Self {
            fallback_t,
            last_t: None,
            scratch: ParseScratch::new(patterns()),
        }
    }

    fn reset(&mut self) {
        self.last_t = None;
    }

    /// 解析一行日志，返回该行产生的事件（通常 0 或 1 条）。
    #[cfg(test)]
    fn feed_line(&mut self, line: &str) -> Vec<LogEvent> {
        let mut out = Vec::new();
        self.feed_line_into(line, &mut out);
        out
    }

    /// 解析一行并追加到调用方批次，回放时不逐行分配事件数组。
    fn feed_line_into(&mut self, line: &str, out: &mut Vec<LogEvent>) {
        let p = patterns();
        let bytes = line.as_bytes();
        let t = if valid_prefix(bytes) {
            let t = prefix_time(bytes);
            self.last_t = Some(t);
            t
        } else {
            self.last_t.unwrap_or(self.fallback_t)
        };
        if !pre_filter(bytes, byte_filter()) {
            return;
        }
        parse_payload(line, t, p, &mut self.scratch, out);
    }
}

/// 事件写入端：并行解码用内联槽位，回放/详情用可复用 Vec。
trait EventSink {
    fn push(&mut self, event: LogEvent);
}

impl EventSink for Vec<LogEvent> {
    #[inline]
    fn push(&mut self, event: LogEvent) {
        Vec::push(self, event);
    }
}

/// 单行最多两条事件（PlayDeadAnimation 明细+死因、SoloRaid 楼层+初始化），内联存放避免逐行分配。
#[derive(Default)]
struct InlineEvents {
    first: Option<LogEvent>,
    second: Option<LogEvent>,
}

impl EventSink for InlineEvents {
    #[inline]
    fn push(&mut self, event: LogEvent) {
        if self.first.is_none() {
            self.first = Some(event);
        } else if self.second.is_none() {
            self.second = Some(event);
        } else {
            debug_assert!(false, "日志行产生的事件超过两条");
        }
    }
}

impl InlineEvents {
    fn into_events(self) -> impl Iterator<Item = LogEvent> {
        self.first.into_iter().chain(self.second.into_iter())
    }
}

/// 复用捕获位置后的分组只读视图。
struct GroupRef<'a> {
    line: &'a str,
    locs: &'a regex::CaptureLocations,
}

impl<'a> GroupRef<'a> {
    #[inline]
    fn get(&self, index: usize) -> Option<&'a str> {
        let (start, end) = self.locs.get(index)?;
        self.line.get(start..end)
    }
}

impl<'a> std::ops::Index<usize> for GroupRef<'a> {
    type Output = str;

    #[inline]
    fn index(&self, index: usize) -> &str {
        self.get(index).expect("捕获组必须匹配")
    }
}

/// 各事件正则的捕获位置复用，避免每条候选行分配捕获存储。
/// 手写化分支已不再使用 capture_locations；仅低频 regex 分支（rift/mvp/finish/settle/taskbar/reward）保留槽位。
struct ParseScratch {
    factor: regex::CaptureLocations,
    finish: regex::CaptureLocations,
    mvp: regex::CaptureLocations,
    mvp_meta: regex::CaptureLocations,
    reward: regex::CaptureLocations,
    rift_boss_active: regex::CaptureLocations,
    rift_boss_pick: regex::CaptureLocations,
    rift_clear: regex::CaptureLocations,
    rift_enter: regex::CaptureLocations,
    rift_spawn: regex::CaptureLocations,
    rift_timer: regex::CaptureLocations,
    settle: regex::CaptureLocations,
    settle_new: regex::CaptureLocations,
    taskbar: regex::CaptureLocations,
}

impl ParseScratch {
    fn new(p: &Patterns) -> Self {
        Self {
            rift_enter: p.rift.enter.capture_locations(),
            rift_spawn: p.rift.spawn.capture_locations(),
            rift_clear: p.rift.clear.capture_locations(),
            rift_boss_pick: p.rift.boss_pick.capture_locations(),
            rift_boss_active: p.rift.boss_active.capture_locations(),
            rift_timer: p.rift.timer.capture_locations(),
            mvp: p.mvp.capture_locations(),
            mvp_meta: p.mvp_meta.capture_locations(),
            factor: p.factor.capture_locations(),
            finish: p.finish.capture_locations(),
            settle_new: p.settle_new.capture_locations(),
            settle: p.settle.capture_locations(),
            reward: p.reward.capture_locations(),
            taskbar: p.taskbar.capture_locations(),
        }
    }
}

/// 解码已筛选的行；顺序和并行解析共用相同的分支优先级。
fn parse_payload<S: EventSink>(
    line: &str,
    t: f64,
    p: &Patterns,
    scratch: &mut ParseScratch,
    out: &mut S,
) {
    if line.contains("LevelId :") {
        // 等价正则：LevelId : (\w+), LevelPackage : (\S+)
        let hit = scan_retry(line, "LevelId : ", |scan| {
            let id = scan.ident()?;
            if !scan.lit(", LevelPackage : ") {
                return None;
            }
            let pkg = scan.word()?;
            Some((id, pkg))
        });
        if let Some((id, pkg)) = hit {
            // 保留原始 levelId；归一化只在前端显示/匹配时做，不能当作权威地图 ID
            out.push(LogEvent::Level {
                t,
                level_id: line[id.0..id.1].to_string(),
                package: line[pkg.0..pkg.1].to_string(),
            });
        }
        return;
    }
    if line.contains("ACharacterBase::Start RealUseSkill") {
        // 等价正则：ACharacterBase::Start RealUseSkill,Eid:(\d+),SkillI:(\d+),LocalRole:(\d+)
        if let Some(nums) = scan_lit_ints(
            line,
            &[
                "ACharacterBase::Start RealUseSkill,Eid:",
                ",SkillI:",
                ",LocalRole:",
                "",
            ],
        ) {
            // 只认起手：参考正则同时命中 Finish/RealStopSkill，会把每次施放放大 3 倍
            out.push(LogEvent::Skill {
                t,
                eid: nums[0],
                skill_id: nums[1],
                local_role: nums[2],
                phase: Some("start"),
                action: Some("use"),
            });
        }
        return;
    }
    if line.contains("MonsterDeadAnimationEnd") {
        // 等价正则：MonsterDeadAnimationEnd\. DamageCauserLocation=X=(-?[\d.]+) Y=(-?[\d.]+) Z=(-?[\d.]+)
        let loc = scan_retry(
            line,
            "MonsterDeadAnimationEnd. DamageCauserLocation=X=",
            |scan| {
                let x = scan.numdots()?;
                if !scan.lit(" Y=") {
                    return None;
                }
                let y = scan.numdots()?;
                if !scan.lit(" Z=") {
                    return None;
                }
                let z = scan.numdots()?;
                Some((x, y, z))
            },
        );
        if let Some((x, y, z)) = loc {
            out.push(LogEvent::DeathLoc {
                t,
                x: float(&line[x.0..x.1]),
                y: float(&line[y.0..y.1]),
                z: float(&line[z.0..z.1]),
            });
            return;
        }
        // 等价正则：MonsterDeadAnimationEnd\. Monster (\S+?)_C_(\d+) Eid (-?\d+) CreateType is (\w*) CreatorId is (-?\d+)
        let full = scan_retry(line, "MonsterDeadAnimationEnd. Monster ", |scan| {
            scan.lazy_expand(|s| {
                if !s.lit("_C_") {
                    return None;
                }
                let obj = s.digits()?;
                if !s.lit(" Eid ") {
                    return None;
                }
                let eid = s.sdigits()?;
                if !s.lit(" CreateType is ") {
                    return None;
                }
                // (\w*) 可空：贪婪取最长 word 段（正则回溯语义与连续 word 字符一致）
                let ws = s.pos;
                let _ = s.ident();
                let we = s.pos;
                if !s.lit(" CreatorId is ") {
                    return None;
                }
                let creator = s.sdigits()?;
                Some((obj, eid, (ws, we), creator))
            })
        });
        if let Some((bp, (obj, eid, ctype, creator))) = full {
            out.push(LogEvent::Death {
                t,
                bp: line[bp.0..bp.1].to_string(),
                obj_id: int(&line[obj.0..obj.1]),
                eid: int(&line[eid.0..eid.1]),
                create_type: line[ctype.0..ctype.1].to_string(),
                creator_id: int(&line[creator.0..creator.1]),
            });
        // 等价正则：MonsterDeadAnimationEnd\. Monster (\S+?)_C_(\d+) Eid (-?\d+)
        } else if let Some((bp, (obj, eid))) =
            scan_retry(line, "MonsterDeadAnimationEnd. Monster ", |scan| {
                scan.lazy_expand(|s| {
                    if !s.lit("_C_") {
                        return None;
                    }
                    let obj = s.digits()?;
                    if !s.lit(" Eid ") {
                        return None;
                    }
                    let eid = s.sdigits()?;
                    Some((obj, eid))
                })
            })
        {
            // 参考解析器的精简兜底行没有 CreateType/CreatorId，用空值占位保住这次击杀
            out.push(LogEvent::Death {
                t,
                bp: line[bp.0..bp.1].to_string(),
                obj_id: int(&line[obj.0..obj.1]),
                eid: int(&line[eid.0..eid.1]),
                create_type: String::new(),
                creator_id: 0,
            });
        }
        return;
    }
    if line.contains("PlayDeadAnimation") {
        // 等价正则：PlayDeadAnimation\. Monster (BP_\S+?)_C_(\d+) Eid (-?\d+) CreateType is (\w*) CreatorId is (-?\d+)
        let detail = scan_retry(line, "PlayDeadAnimation. Monster ", |scan| {
            if !scan.lit("BP_") {
                return None;
            }
            scan.pos -= "BP_".len();
            scan.lazy_expand(|s| {
                if !s.lit("_C_") {
                    return None;
                }
                let obj = s.digits()?;
                if !s.lit(" Eid ") {
                    return None;
                }
                let eid = s.sdigits()?;
                if !s.lit(" CreateType is ") {
                    return None;
                }
                let ws = s.pos;
                let _ = s.ident();
                let we = s.pos;
                if !s.lit(" CreatorId is ") {
                    return None;
                }
                let creator = s.sdigits()?;
                Some((obj, eid, (ws, we), creator))
            })
        });
        if let Some((bp, (obj, eid, ctype, creator))) = detail {
            out.push(LogEvent::DeadDetail {
                t,
                bp: line[bp.0..bp.1].to_string(),
                obj_id: int(&line[obj.0..obj.1]),
                eid: int(&line[eid.0..eid.1]),
                create_type: line[ctype.0..ctype.1].to_string(),
                creator_id: int(&line[creator.0..creator.1]),
            });
        }
        // 等价正则：Monster (\S+?)_C_(\d+) PlayDeadAnimation\. DeathReason is (\w+)
        let reason = scan_retry(line, "Monster ", |scan| {
            scan.lazy_expand(|s| {
                if !s.lit("_C_") {
                    return None;
                }
                let obj = s.digits()?;
                if !s.lit(" PlayDeadAnimation. DeathReason is ") {
                    return None;
                }
                let reason = s.ident()?;
                Some((obj, reason))
            })
        });
        if let Some((bp, (obj, rs))) = reason {
            out.push(LogEvent::Reason {
                t,
                bp: line[bp.0..bp.1].to_string(),
                obj_id: int(&line[obj.0..obj.1]),
                reason: line[rs.0..rs.1].to_string(),
            });
        }
        return;
    }
    if line.contains("WBP_MainBar_C:SetName") {
        // 等价正则：actor = WBP_MainBar_C:SetName\s+\S+\s+.*?(BP_\w+)\s*$；slot = WBP_MainBar_C:SetName\s+(\S+)
        // 行形如 `...SetName 1\tnil\tfalse\tBP_PlayerCharacter_C_2147478264`：\s*$ 与 .*? 共同决定
        // BP 捕获取「行尾去空白后最后一串连续 \w 且以 BP_ 开头」；逐词左起尝试与正则首位语义一致
        // （非 BP_ 开头的 \w 词在词内位置永远不会让 (BP_\w+) 命中，词首不会则全词不会）。
        let bytes = line.as_bytes();
        let mut line_end = bytes.len();
        while line_end > 0 && matches!(bytes[line_end - 1], b' ' | b'\t') {
            line_end -= 1;
        }
        let mut ws = line_end;
        while ws > 0 && matches!(bytes[ws - 1], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_') {
            ws -= 1;
        }
        let bp_hit = if ws < line_end && bytes[ws..line_end].starts_with(b"BP_") {
            // 还需满足 SetName\s+\S+\s+ 前缀：锚点后一个非空白词再加一个空白
            scan_retry(line, "WBP_MainBar_C:SetName", |scan| {
                if !scan.spaces() {
                    return None;
                }
                let slot = scan.word()?;
                if !scan.spaces() {
                    return None;
                }
                Some(slot)
            })
            .filter(|slot| slot.1 < ws)
            .map(|slot| (slot, ws, line_end))
        } else {
            None
        };
        if let Some((slot, bp_start, bp_end)) = bp_hit {
            let bp = &line[bp_start..bp_end];
            // 只把玩家/协战角色记为槽位；BOSS 召唤物也会打印 SetName，忽略以免污染槽位
            if bp.starts_with("BP_PlayerCharacter") || bp.starts_with("BP_PhantomCharacter") {
                out.push(LogEvent::SlotSet {
                    t,
                    slot: line[slot.0..slot.1].to_string(),
                    bp: Some(bp.to_string()),
                });
            }
        }
        return;
    }
    if line.contains("Character Name: BP_") {
        // 等价正则：Character Name: (BP_\w+?) Init Success.*?Eid:\s*(\d+)
        // `\w+?` 懒惰=\w 首段（\w 不含空格，扩展在首个空格必然停）；`.*?` 懒惰=其后首个 `Eid:`。
        let hit = scan_retry(line, "Character Name: BP_", |scan| {
            // 锚点已含 BP_，捕获组 (BP_\w+?) 需把前缀补回区间
            let name_start = scan.pos - "BP_".len();
            let _ = scan.ident()?;
            let name = (name_start, scan.pos);
            if !scan.lit(" Init Success") {
                return None;
            }
            let eid_lit = memchr::memmem::find(&scan.b[scan.pos..], b"Eid:")? + scan.pos;
            let mut s2 = Scan::new(line, eid_lit + 4);
            s2.spaces0();
            let eid = s2.digits()?;
            Some((name, eid))
        });
        if let Some((bp, eid)) = hit {
            out.push(LogEvent::EidInit {
                t,
                bp: line[bp.0..bp.1].to_string(),
                eid: int(&line[eid.0..eid.1]),
            });
        }
        return;
    }
    if line.contains("CreateAIUnit Type Monster") {
        // 等价正则：CreateAIUnit Type Monster, UnitId (\d+), Eid (-?\d+)
        let hit = scan_retry(line, "CreateAIUnit Type Monster, UnitId ", |scan| {
            let unit = scan.digits()?;
            if !scan.lit(", Eid ") {
                return None;
            }
            let eid = scan.sdigits()?;
            Some((unit, eid))
        });
        if let Some((unit, eid)) = hit {
            out.push(LogEvent::AiCreate {
                t,
                unit_id: int(&line[unit.0..unit.1]),
                eid: int(&line[eid.0..eid.1]),
            });
        }
        return;
    }
    if line.contains("CreateUnitSuccess") {
        // 等价正则：CreateUnitSuccess\s+Eid:\s*(-?\d+)\s+UnitId:\s*(-?\d+)\s+UnitType:\s*(\w+)\s+Loc:\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)
        let hit = scan_retry(line, "CreateUnitSuccess", |scan| {
            if !scan.spaces() || !scan.lit("Eid:") {
                return None;
            }
            scan.spaces0();
            let eid = scan.sdigits()?;
            if !scan.spaces() || !scan.lit("UnitId:") {
                return None;
            }
            scan.spaces0();
            let unit_id = scan.sdigits()?;
            if !scan.spaces() || !scan.lit("UnitType:") {
                return None;
            }
            scan.spaces0();
            let utype = scan.ident()?;
            if !scan.spaces() || !scan.lit("Loc:") {
                return None;
            }
            scan.spaces0();
            let x = scan.numdots()?;
            if !scan.spaces() {
                return None;
            }
            let y = scan.numdots()?;
            if !scan.spaces() {
                return None;
            }
            let z = scan.numdots()?;
            Some((eid, unit_id, utype, x, y, z))
        });
        if let Some((eid, unit_id, utype, x, y, z)) = hit {
            out.push(LogEvent::UnitCreate {
                t,
                eid: int(&line[eid.0..eid.1]),
                unit_id: int(&line[unit_id.0..unit_id.1]),
                unit_type: line[utype.0..utype.1].to_string(),
                x: float(&line[x.0..x.1]),
                y: float(&line[y.0..y.1]),
                z: float(&line[z.0..z.1]),
            });
        }
        return;
    }
    if line.contains("打中位置") {
        // 等价正则：打中位置：V\(X=(-?[\d.]+), Y=(-?[\d.]+), Z=(-?[\d.]+)\)(?:.*?Pawn名字：([^,\s]+))?
        // 可选组语义：懒惰 .*? 总能匹配（可为空），故只要 `Pawn名字：` 在 ) 之后出现，捕获必然存在；
        // 捕获取首个出现位置之后、不含 `,`/空白的最长前缀（左侧首位语义，非字节序贪婪——已核对真实日志无歧义样本）。
        let hit = scan_retry(line, "打中位置：V(X=", |scan| {
            let x = scan.numdots()?;
            if !scan.lit(", Y=") {
                return None;
            }
            let y = scan.numdots()?;
            if !scan.lit(", Z=") {
                return None;
            }
            let z = scan.numdots()?;
            if !scan.lit(")") {
                return None;
            }
            Some((x, y, z, scan.pos))
        });
        if let Some((x, y, z, rest_from)) = hit {
            let pawn = memchr::memmem::find(&line.as_bytes()[rest_from..], "Pawn名字：".as_bytes())
                .map(|i| {
                    let start = rest_from + i + "Pawn名字：".len();
                    let bytes = line.as_bytes();
                    let mut end = start;
                    while end < bytes.len() && !matches!(bytes[end], b',' | b' ' | b'\t' | b'\r') {
                        end += 1;
                    }
                    line[start..end].to_string()
                });
            out.push(LogEvent::Hit {
                t,
                x: float(&line[x.0..x.1]),
                y: float(&line[y.0..y.1]),
                z: float(&line[z.0..z.1]),
                pawn,
            });
        }
        return;
    }
    if line.contains("EMMonsterSpawn") {
        // 等价正则：CalcTeamNeedSpawnMonsterInfos UnitSpawnId: (\d+) TotalNeed: (\d+) MembersNum: (\d+) ExpectedSum: (\d+) AliveSum: (\d+)
        if let Some(n) = scan_lit_ints(
            line,
            &[
                "CalcTeamNeedSpawnMonsterInfos UnitSpawnId: ",
                " TotalNeed: ",
                " MembersNum: ",
                " ExpectedSum: ",
                " AliveSum: ",
                "",
            ],
        ) {
            out.push(LogEvent::Alive {
                t,
                unit_spawn_id: n[0],
                total_need: n[1],
                members_num: n[2],
                expected_sum: n[3],
                alive_sum: n[4],
            });
            return;
        }
        // 等价正则：配额对齐 UnitSpawnId: (\d+) NeedBeforeQuota: (\d+) QuotaLeft: (\d+) TotalNeed: (\d+)
        if let Some(n) = scan_lit_ints(
            line,
            &[
                "配额对齐 UnitSpawnId: ",
                " NeedBeforeQuota: ",
                " QuotaLeft: ",
                " TotalNeed: ",
                "",
            ],
        ) {
            out.push(LogEvent::Quota {
                t,
                unit_spawn_id: n[0],
                need_before: n[1],
                quota_left: n[2],
                total_need: n[3],
            });
            return;
        }
        // 等价正则：SpawnNextTeam 刷第 (\d+) 队 UnitSpawnId: (\d+) TeamLocs: (\d+)
        if let Some(n) = scan_lit_ints(
            line,
            &[
                "SpawnNextTeam 刷第 ",
                " 队 UnitSpawnId: ",
                " TeamLocs: ",
                "",
            ],
        ) {
            out.push(LogEvent::Team {
                t,
                index: n[0],
                unit_spawn_id: n[1],
                team_locs: n[2],
            });
        }
        return;
    }
    if line.contains("CurrentRegionId is") {
        // 等价正则：CurrentRegionId is\t(\d+)
        if let Some(n) = scan_lit_ints(line, &["CurrentRegionId is\t", ""]) {
            out.push(LogEvent::Region { t, region_id: n[0] });
        }
        return;
    }
    if line.contains("LogTaskbarReward: DispatchJson:") && line.contains("\"type\":\"reward\"") {
        if p.reward.captures_read(&mut scratch.reward, line).is_some() {
            let caps = GroupRef {
                line,
                locs: &scratch.reward,
            };
            out.push(LogEvent::Reward {
                t,
                json: caps[1].to_string(),
            });
        }
        return;
    }
    if line.contains("CalculateMVP") {
        if p.mvp.captures_read(&mut scratch.mvp, line).is_some() {
            let caps = GroupRef {
                line,
                locs: &scratch.mvp,
            };
            out.push(LogEvent::Mvp {
                t,
                index: int(&caps[1]),
                name: caps[2].trim().to_string(),
                damage: float(&caps[3]),
                score: float(&caps[4]),
            });
            return;
        }
        if p.mvp_meta
            .captures_read(&mut scratch.mvp_meta, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.mvp_meta,
            };
            out.push(LogEvent::MvpMeta {
                t,
                score: float(&caps[1]),
                index: int(&caps[2]),
                name: caps[3].to_string(),
            });
            return;
        }
        if p.factor.captures_read(&mut scratch.factor, line).is_some() {
            let caps = GroupRef {
                line,
                locs: &scratch.factor,
            };
            out.push(LogEvent::Factor {
                t,
                value: float(&caps[1]),
            });
        }
        return;
    }
    if line.contains("OnRewardRateUpdate") {
        // 等价正则：OnRewardRateUpdate\s+(Bonus|Exp)\s+(-?\d+)
        let hit = scan_retry(line, "OnRewardRateUpdate", |scan| {
            if !scan.spaces() {
                return None;
            }
            let kind = scan.ident()?;
            if !scan.spaces() {
                return None;
            }
            let value = scan.sdigits()?;
            Some((kind, value))
        });
        if let Some((kind, value)) = hit {
            let k = &line[kind.0..kind.1];
            if k == "Bonus" || k == "Exp" {
                out.push(LogEvent::RewardRate {
                    t,
                    kind: if k == "Bonus" { "bonus" } else { "exp" }.to_string(),
                    value: int(&line[value.0..value.1]),
                });
            }
        }
        return;
    }
    if line.contains("RefreshRoleSkillButton") {
        // 等价正则：RefreshRoleSkillButton\s+\d+\s+(\d+)
        let hit = scan_retry(line, "RefreshRoleSkillButton", |scan| {
            if !scan.spaces() {
                return None;
            }
            let _ = scan.digits()?;
            if !scan.spaces() {
                return None;
            }
            scan.digits()
        });
        if let Some(skill) = hit {
            out.push(LogEvent::PanelSkill {
                t,
                skill_id: int(&line[skill.0..skill.1]),
            });
        }
        return;
    }
    if line.contains("预加载副本战斗资源") {
        // 等价正则：预加载副本战斗资源，UnitId：(\d+)\s+加载数量：\s*(\d+)
        let hit = scan_retry(line, "预加载副本战斗资源，UnitId：", |scan| {
            let unit = scan.digits()?;
            if !scan.spaces() || !scan.lit("加载数量：") {
                return None;
            }
            scan.spaces0();
            let count = scan.digits()?;
            Some((unit, count))
        });
        if let Some((unit, count)) = hit {
            out.push(LogEvent::Preload {
                t,
                unit_id: int(&line[unit.0..unit.1]),
                count: int(&line[count.0..count.1]),
            });
        }
        return;
    }
    if line.contains("SendTaskbarDungeonStatus") {
        if p.taskbar
            .captures_read(&mut scratch.taskbar, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.taskbar,
            };
            out.push(LogEvent::Taskbar {
                t,
                id: int(&caps[1]),
                status: caps[2].to_string(),
                name: caps[3].trim().to_string(),
            });
        }
        return;
    }
    if line.contains("InitDungeonComponent") {
        // 等价正则：InitDungeonComponent 初始化成功！GameModeType: (\w+)
        let hit = scan_retry(
            line,
            "InitDungeonComponent 初始化成功！GameModeType: ",
            |scan| scan.ident(),
        );
        if let Some(mode) = hit {
            out.push(LogEvent::DunInit {
                t,
                mode: line[mode.0..mode.1].to_string(),
            });
        }
        return;
    }
    if line.contains("SystemGuide EnterDungeonEvent") {
        // 等价正则：SystemGuide EnterDungeonEvent DungeonId:\s*(\d+)
        let hit = scan_retry(line, "SystemGuide EnterDungeonEvent DungeonId:", |scan| {
            scan.spaces0();
            scan.digits()
        });
        if let Some(d) = hit {
            out.push(LogEvent::EnterGuide {
                t,
                dungeon_id: int(&line[d.0..d.1]),
            });
        }
        return;
    }
    if line.contains("RealOnDungeonFinish") {
        if p.finish.captures_read(&mut scratch.finish, line).is_some() {
            let caps = GroupRef {
                line,
                locs: &scratch.finish,
            };
            out.push(LogEvent::Finish {
                t,
                dungeon_id: int(&caps[1]),
                ok: &caps[2] == "true",
                player_time: caps.get(3).map(float),
                game_time: caps.get(4).map(float),
            });
        }
        return;
    }
    if line.contains("OnDungeonFinish, DungeonId is") {
        if p.settle_new
            .captures_read(&mut scratch.settle_new, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.settle_new,
            };
            out.push(LogEvent::Settle {
                t,
                win: &caps[2] == "true",
                player_time: caps.get(3).and_then(parse_time),
                game_time: caps.get(4).and_then(parse_time),
                dungeon_id: int(&caps[1]),
            });
        }
        return;
    }
    if line.contains("MapLevelName is") {
        // 等价正则：MapLevelName is (\S+)
        let hit = scan_retry(line, "MapLevelName is ", |scan| scan.word());
        if let Some(path) = hit {
            let raw = &line[path.0..path.1];
            let name = raw.rsplit('/').next().unwrap_or(raw).to_string();
            out.push(LogEvent::Map { t, name });
        }
        return;
    }
    if line.contains("EnterDungeon callback") {
        // 等价正则：EnterDungeon callback, Ret is (\d+), DungeonId is (\d+)
        if let Some(n) = scan_lit_ints(
            line,
            &["EnterDungeon callback, Ret is ", ", DungeonId is ", ""],
        ) {
            out.push(LogEvent::DunEnter {
                t,
                dungeon_id: n[1],
            });
        }
        return;
    }
    if line.contains("CurrentModelId is") {
        // 等价正则：Monster (\S+?)_C_(\d+) CurrentModelId is (\d+)
        let hit = scan_retry(line, "Monster ", |scan| {
            scan.lazy_expand(|s| {
                if !s.lit("_C_") {
                    return None;
                }
                let obj = s.digits()?;
                if !s.lit(" CurrentModelId is ") {
                    return None;
                }
                let model = s.digits()?;
                Some((obj, model))
            })
        });
        if let Some((bp, (obj, model))) = hit {
            out.push(LogEvent::Spawn {
                t,
                bp: line[bp.0..bp.1].to_string(),
                obj_id: int(&line[obj.0..obj.1]),
                model_id: int(&line[model.0..model.1]),
            });
        }
        return;
    }
    if line.contains("Monster::RealOnDead") {
        // 等价正则：Monster::RealOnDead\s+(BP_\S+?)_C_(\d+)(?:,\s*(-?\d+))?
        let hit = scan_retry(line, "Monster::RealOnDead", |scan| {
            if !scan.spaces() {
                return None;
            }
            // 捕获组 (BP_\S+?) 要求名字以 BP_ 开头
            if !scan.lit("BP_") {
                return None;
            }
            scan.pos -= "BP_".len();
            let (name, (obj, dead)) = scan.lazy_expand(|s| {
                if !s.lit("_C_") {
                    return None;
                }
                let obj = s.digits()?;
                // 可选组 (?:,\s*(-?\d+))?：贪婪尝试，缺逗号则放弃
                let dead = if s.lit(",") {
                    s.spaces0();
                    s.sdigits()
                } else {
                    None
                };
                Some((obj, dead))
            })?;
            Some((name, obj, dead))
        });
        if let Some((bp, obj, dead)) = hit {
            out.push(LogEvent::RealDead {
                t,
                bp: line[bp.0..bp.1].to_string(),
                obj_id: int(&line[obj.0..obj.1]),
                dead_type: dead.map(|r| int(&line[r.0..r.1])),
            });
        }
        return;
    }
    if line.contains("RiftComponent:") {
        if p.rift
            .enter
            .captures_read(&mut scratch.rift_enter, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.rift_enter,
            };
            out.push(LogEvent::RiftEnterRoom {
                t,
                room_id: int(&caps[1]),
            });
        } else if p
            .rift
            .spawn
            .captures_read(&mut scratch.rift_spawn, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.rift_spawn,
            };
            out.push(LogEvent::RiftSpawn {
                t,
                room_id: int(&caps[1]),
                spawn_id: int(&caps[2]),
            });
        } else if p
            .rift
            .clear
            .captures_read(&mut scratch.rift_clear, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.rift_clear,
            };
            out.push(LogEvent::RiftClear {
                t,
                room_id: int(&caps[1]),
            });
        } else if p.rift.total.is_match(line) {
            out.push(LogEvent::RiftTotal { t });
        } else if p
            .rift
            .boss_pick
            .captures_read(&mut scratch.rift_boss_pick, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.rift_boss_pick,
            };
            out.push(LogEvent::RiftBossPick {
                t,
                unit_id: int(&caps[1]),
            });
        } else if p
            .rift
            .boss_active
            .captures_read(&mut scratch.rift_boss_active, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.rift_boss_active,
            };
            out.push(LogEvent::RiftBossActive {
                t,
                eid: int(&caps[1]),
                unit_id: int(&caps[2]),
            });
        } else if p.rift.boss_dead.is_match(line) {
            out.push(LogEvent::RiftBossDead { t });
        } else if p.rift.init.is_match(line) {
            out.push(LogEvent::RiftInit { t });
        } else if p
            .rift
            .timer
            .captures_read(&mut scratch.rift_timer, line)
            .is_some()
        {
            let caps = GroupRef {
                line,
                locs: &scratch.rift_timer,
            };
            out.push(LogEvent::RiftTimer {
                t,
                total_time: int(&caps[1]),
            });
        }
        return;
    }
    if line.contains("SetPhantomName") {
        // 等价正则：NameKey\s+(\S+) / ContentEN\s+(\S+) / GetText\s+(.+?)\s*$（分支顺序 = else-if 顺序）
        if let Some(hit) = scan_retry(line, "SetPhantomName NameKey", |scan| {
            if !scan.spaces() {
                return None;
            }
            scan.word()
        }) {
            out.push(LogEvent::SlotName {
                t,
                key: line[hit.0..hit.1].to_string(),
            });
        } else if let Some(hit) = scan_retry(line, "SetPhantomName ContentEN", |scan| {
            if !scan.spaces() {
                return None;
            }
            scan.word()
        }) {
            out.push(LogEvent::SlotEn {
                t,
                code: line[hit.0..hit.1].to_string(),
            });
        } else if let Some(hit) = scan_retry(line, "SetPhantomName GetText", |scan| {
            if !scan.spaces() {
                return None;
            }
            // (.+?)\s*$：懒惰扩展内容与行尾空白切分——尾随空白全归 \s* 时捕获最短；含内部空白的
            // 最短切分即「去掉尾随空格/制表」后的首个非空白段。等价实现：剩余内容去尾随空白即捕获。
            let bytes = scan.b;
            let mut end = bytes.len();
            while end > scan.pos && matches!(bytes[end - 1], b' ' | b'\t') {
                end -= 1;
            }
            (end > scan.pos).then_some((scan.pos, end))
        }) {
            out.push(LogEvent::SlotText {
                t,
                text: line[hit.0..hit.1].trim().to_string(),
            });
        }
        return;
    }
    if line.contains("SoloRaidComponent:Init") {
        // 等价正则：SoloRaidComponent:Init FloorId\s+(\d+)\s+Level\s+(\d+)
        let floor = scan_retry(line, "SoloRaidComponent:Init FloorId", |scan| {
            if !scan.spaces() {
                return None;
            }
            let f = scan.digits()?;
            if !scan.spaces() || !scan.lit("Level") || !scan.spaces() {
                return None;
            }
            let lv = scan.digits()?;
            Some((f, lv))
        });
        if let Some((f, lv)) = floor {
            out.push(LogEvent::SoloFloor {
                t,
                floor_id: int(&line[f.0..f.1]),
                level: int(&line[lv.0..lv.1]),
            });
        }
        // 等价正则：SoloRaidComponent:Init!\s+(\d+)
        let init = scan_retry(line, "SoloRaidComponent:Init!", |scan| {
            if !scan.spaces() {
                return None;
            }
            scan.digits()
        });
        if let Some(d) = init {
            out.push(LogEvent::SoloInit {
                t,
                dungeon_id: int(&line[d.0..d.1]),
            });
        }
        return;
    }
    if line.contains("DungeonSettlement: OnLoaded") {
        if p.settle.captures_read(&mut scratch.settle, line).is_some() {
            let caps = GroupRef {
                line,
                locs: &scratch.settle,
            };
            out.push(LogEvent::Settle {
                t,
                win: &caps[1] == "true",
                player_time: caps.get(2).and_then(parse_time),
                game_time: None,
                dungeon_id: int(&caps[3]),
            });
        }
        return;
    }
    if line.contains("OnEnterHardBoss") {
        // 等价正则：OnEnterHardBoss\t(\d+)\t(\d+)
        if let Some(n) = scan_lit_ints(line, &["OnEnterHardBoss\t", "\t", ""]) {
            out.push(LogEvent::HbEnter {
                t,
                boss_id: n[0],
                diff: n[1],
            });
        }
        return;
    }
    if line.contains("BattleNum =") {
        // 等价正则：Vote::: BattleNum = (\d+)
        if let Some(n) = scan_lit_ints(line, &["Vote::: BattleNum = ", ""]) {
            out.push(LogEvent::Vote {
                t,
                battle_num: n[0],
            });
        }
        return;
    }
    if line.contains("LogInit: Command Line") {
        // 等价正则：LogInit: Command Line: (.*)$（未锚定、.* 贪婪到行尾 ⇒ 取首个出现位置之后剩余全部）
        if let Some(at) = memchr::memmem::find(line.as_bytes(), b"LogInit: Command Line: ") {
            let rest = &line[at + "LogInit: Command Line: ".len()..];
            out.push(LogEvent::Cmd {
                t,
                line: rest.trim().to_string(),
            });
        }
        return;
    }
    if line.contains("bEnableShippingLog") {
        // 等价正则：bEnableShippingLog (\w+), bForceEnableShippingLog (\w+), bEffectiveEnableShippingLog (\w+)
        let hit = scan_retry(line, "bEnableShippingLog ", |scan| {
            let enable = scan.ident()?;
            if !scan.lit(", bForceEnableShippingLog ") {
                return None;
            }
            let force = scan.ident()?;
            if !scan.lit(", bEffectiveEnableShippingLog ") {
                return None;
            }
            let effective = scan.ident()?;
            Some((enable, force, effective))
        });
        if let Some((enable, force, effective)) = hit {
            out.push(LogEvent::Diag {
                t,
                enable: &line[enable.0..enable.1] == "True",
                force: &line[force.0..force.1] == "True",
                effective: &line[effective.0..effective.1] == "True",
            });
        }
    }
}

fn int(value: &str) -> i64 {
    value.parse().unwrap_or_default()
}

/// 等价于未锚定正则 `lit0(\d+)lit1(\d+)lit2` 的手写扫描（字面量与数字段交错、紧邻无间隔）：
/// lit0 在行内逐次出现位置尝试，其后每段必须是「紧邻的 \d+ 然后紧邻的下一个字面量」；
/// 末尾多出的内容不影响（未锚定）；返回各 `(\d+)` 段，全部出现位置都失败即 None。
/// 示例：regex `A,Eid:(\d+),S:(\d+)` ⇨ scan_lit_ints(line, &["A,Eid:", ",S:", ""])。
/// 手写扫描器：在 `line` 从 `from` 起按字节推进，复刻简单正则段的提取语义。
/// 所有方法返回是否成功；失败时调用方应放弃当前起始位置（与正则回溯到下一出现位置对齐）。
struct Scan<'a> {
    b: &'a [u8],
    pos: usize,
}

impl<'a> Scan<'a> {
    fn new(line: &'a str, from: usize) -> Self {
        Self {
            b: line.as_bytes(),
            pos: from,
        }
    }

    /// 紧邻匹配字面量（正则中两个捕获组之间的固定文本）
    fn lit(&mut self, s: &'static str) -> bool {
        let lit = s.as_bytes();
        if self.b.len() < self.pos + lit.len() || &self.b[self.pos..self.pos + lit.len()] != lit {
            return false;
        }
        self.pos += lit.len();
        true
    }

    /// `\d+`：至少一个 ASCII 数字，返回字节区间（数值解析沿用 int() 与原路径一致）
    fn digits(&mut self) -> Option<(usize, usize)> {
        let start = self.pos;
        while self.pos < self.b.len() && self.b[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        (self.pos > start).then_some((start, self.pos))
    }

    /// `-?\d+`：可选负号加数字，返回含符号的字节区间
    fn sdigits(&mut self) -> Option<(usize, usize)> {
        let start = self.pos;
        if self.pos < self.b.len() && self.b[self.pos] == b'-' {
            self.pos += 1;
        }
        let ds = self.pos;
        while self.pos < self.b.len() && self.b[self.pos].is_ascii_digit() {
            self.pos += 1;
        }
        (self.pos > ds).then_some((start, self.pos))
    }

    /// `\s`：单个空白（正则 \s 在 ASCII 之外还含 Unicode 空白；日志行此处只出空格/制表，两实现一致）
    fn space1(&mut self) -> bool {
        if self.pos < self.b.len() && matches!(self.b[self.pos], b' ' | b'\t') {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    /// `\s+`：一个以上空白
    fn spaces(&mut self) -> bool {
        let start = self.pos;
        while self.space1() {}
        self.pos > start
    }

    /// `\s*`：零个以上空白
    fn spaces0(&mut self) {
        while self.space1() {}
    }

    /// `\S+`：一个以上非空白，返回字节区间
    fn word(&mut self) -> Option<(usize, usize)> {
        let start = self.pos;
        while self.pos < self.b.len() && !matches!(self.b[self.pos], b' ' | b'\t') {
            self.pos += 1;
        }
        (self.pos > start).then_some((start, self.pos))
    }

    /// `\w+`：一个以上 [A-Za-z0-9_]，返回字节区间（正则 \w 另含 Unicode 字母，日志标识符为 ASCII）
    fn ident(&mut self) -> Option<(usize, usize)> {
        let start = self.pos;
        while self.pos < self.b.len()
            && matches!(self.b[self.pos], b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_')
        {
            self.pos += 1;
        }
        (self.pos > start).then_some((start, self.pos))
    }

    /// `-?[\d.]+`：符号/数字/小数点混合段（日志坐标与浮点的写法），返回字节区间
    fn numdots(&mut self) -> Option<(usize, usize)> {
        let start = self.pos;
        if self.pos < self.b.len() && self.b[self.pos] == b'-' {
            self.pos += 1;
        }
        let ds = self.pos;
        while self.pos < self.b.len() && matches!(self.b[self.pos], b'0'..=b'9' | b'.') {
            self.pos += 1;
        }
        (self.pos > ds).then_some((start, self.pos))
    }

    /// `(\S+?)` 懒惰扩展驱动：长度 1 起逐字节扩展非空白前缀，每个长度用 `cont` 试后续模式；
    /// 前缀内字节必须是 `\S`（空格/制表外的字节；ASCII 空白不会出现于多字节 UTF-8 内部，
    /// 与正则 `\S` 在纯 ASCII/中文内容下逐字节等价），遇空白或行尾即失败。
    /// 返回（前缀区间, cont 结果）；cont 需自行把 Scan 推进到前缀终点之后。
    fn lazy_expand<T>(
        &mut self,
        mut cont: impl FnMut(&mut Self) -> Option<T>,
    ) -> Option<((usize, usize), T)> {
        let name_start = self.pos;
        let mut len = 1usize;
        loop {
            let end = name_start + len;
            if end > self.b.len() || matches!(self.b[end - 1], b' ' | b'\t') {
                return None;
            }
            self.pos = end;
            if let Some(v) = cont(self) {
                return Some(((name_start, end), v));
            }
            len += 1;
        }
    }
}

/// 未锚定正则重试语义：anchor 字面量逐次出现，parse 在锚点后执行；
/// 全部出现位置失败才返回 None（与 regex 的 leftmost-first 搜索一致）。
/// 返回首个成功位置的解析结果（字节区间相对整行）。
fn scan_retry<T>(
    line: &str,
    anchor: &'static str,
    parse: impl Fn(&mut Scan) -> Option<T>,
) -> Option<T> {
    let b = line.as_bytes();
    let lit = anchor.as_bytes();
    let mut from = 0usize;
    loop {
        let at = memchr::memmem::find(&b[from..], lit)? + from + lit.len();
        let mut scan = Scan::new(line, at);
        if let Some(v) = parse(&mut scan) {
            return Some(v);
        }
        from = at - lit.len() + 1;
    }
}

/// 等价于未锚定正则 `lit0(\d+)lit1(\d+)lit2` 的手写扫描（字面量与数字段交错、紧邻无间隔）：
/// lit0 在行内逐次出现位置尝试，其后每段必须是「紧邻的 \d+ 然后紧邻的下一个字面量」；
/// 末尾多出的内容不影响（未锚定）；返回各 `(\d+)` 段，全部出现位置都失败即 None。
/// 示例：regex `A,Eid:(\d+),S:(\d+)` ⇨ scan_lit_ints(line, &["A,Eid:", ",S:", ""])。
fn scan_lit_ints(line: &str, parts: &[&'static str]) -> Option<[i64; 6]> {
    let b = line.as_bytes();
    let lit0 = parts[0].as_bytes();
    let n_groups = parts.len() - 1;
    debug_assert!(n_groups <= 6);
    let mut from = 0usize;
    loop {
        let first = memchr::memmem::find(&b[from..], lit0)? + from;
        let mut pos = first + lit0.len();
        let mut out = [0i64; 6];
        let mut ok = true;
        for (gi, lit) in parts[1..].iter().enumerate() {
            let mut num = 0i64;
            let mut any = false;
            let mut overflow = false;
            while pos < b.len() && b[pos].is_ascii_digit() {
                if let Some(v) = num
                    .checked_mul(10)
                    .and_then(|v| v.checked_add(i64::from(b[pos] - b'0')))
                {
                    num = v;
                } else {
                    overflow = true;
                }
                pos += 1;
                any = true;
            }
            if !any {
                ok = false;
                break;
            }
            // 与 int() 的 parse().unwrap_or_default() 对齐：i64 溢出按 0 处理
            out[gi] = if overflow { 0 } else { num };
            if !lit.is_empty() {
                if b.len() < pos + lit.len() || &b[pos..pos + lit.len()] != lit.as_bytes() {
                    ok = false;
                    break;
                }
                pos += lit.len();
            }
        }
        if ok {
            return Some(out);
        }
        from = first + 1;
    }
}

fn float(value: &str) -> f64 {
    value.parse().unwrap_or_default()
}

fn parse_time(value: &str) -> Option<f64> {
    if value == "nil" {
        None
    } else {
        value.parse::<f64>().ok()
    }
}

/// 校验行首 25 字节固定时间戳（`[YYYY.MM.DD-HH.MM.SS:mmm]`）。
fn valid_prefix(bytes: &[u8]) -> bool {
    if bytes.len() < 25 {
        return false;
    }
    let digits = |range: Range<usize>| bytes[range].iter().all(|b| b.wrapping_sub(b'0') < 10);
    bytes[0] == b'['
        && digits(1..5)
        && bytes[5] == b'.'
        && digits(6..8)
        && bytes[8] == b'.'
        && digits(9..11)
        && bytes[11] == b'-'
        && digits(12..14)
        && bytes[14] == b'.'
        && digits(15..17)
        && bytes[17] == b'.'
        && digits(18..20)
        && bytes[20] == b':'
        && digits(21..24)
        && bytes[24] == b']'
}

/// 日志行时间戳是 UTC，直接从固定前缀解析为 Unix 秒，不做时区换算。
fn prefix_time(bytes: &[u8]) -> f64 {
    let number = |range: Range<usize>| {
        bytes[range]
            .iter()
            .fold(0i64, |value, b| value * 10 + i64::from(b - b'0'))
    };
    let days = days_from_civil(number(1..5), number(6..8), number(9..11));
    days as f64 * 86_400.0
        + number(12..14) as f64 * 3_600.0
        + number(15..17) as f64 * 60.0
        + number(18..20) as f64
        + number(21..24) as f64 / 1_000.0
}

/// Howard Hinnant 的 civil-from-days 逆向算法（1970-01-01 起的天数）。
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/* ---------- 行预过滤（prefilter） ---------- */

/// 预过滤契约：返回值是 `PRE` 正则语义的上近似（不允许 false negative，允许 false positive）。
/// `parse_payload` 内部仍有完整正则链做精确判定，多放过几行只浪费少量解析时间。
///
/// 结构事实（在 1.69GB / 17.3M 行真实日志上验证）：
/// - 291,746 条候选行里仅 2 条无时间戳（文件头 `LogInit: Command Line` / `bEnableShippingLog`），
///   非时间戳行 98.5% 以 `\t` 开头（续行），全部 0 候选；
/// - 时间戳行布局固定：`[ts][帧号]Channel: body`；非 `L` 开头 channel 的 23.7 万行 0 候选；
/// - 关键字与 channel 严格绑定（见 `pre_filter_channel`），白名单外 channel（LogBuff/LogUIActionRouter 等）无候选。
fn pre_filter(line: &[u8], pre: &regex::bytes::Regex) -> bool {
    if valid_prefix_loose(line) {
        return pre_filter_ts(line, 25, pre);
    }
    // 无时间戳行：`\t` 续行与空行永远不含候选关键字（真实日志 540 万行验证 0 候选），
    // 其他形态（文件头 `LogTemp:`/`LogInit:`、oracle fixture 裸行）走 regex 兜底保召回。
    match line.first() {
        None | Some(b'\t') => false,
        _ => pre.is_match(line),
    }
}

/// 宽松时间戳校验：只验分隔符骨架，数字位留给 `valid_prefix`/`prefix_time` 严格校验。
/// 足够区分时间戳行与 `\t` 续行，且对非法时间戳行保持保守（按时间戳行处理，不会漏候选）。
#[inline]
fn valid_prefix_loose(bytes: &[u8]) -> bool {
    bytes.len() >= 25
        && bytes[0] == b'['
        && bytes[5] == b'.'
        && bytes[8] == b'.'
        && bytes[11] == b'-'
        && bytes[14] == b'.'
        && bytes[17] == b'.'
        && bytes[20] == b':'
        && bytes[24] == b']'
}

fn pre_filter_ts(line: &[u8], base: usize, pre: &regex::bytes::Regex) -> bool {
    let mut p = base;
    if line.get(p) == Some(&b'[') {
        // 帧号 close 在数字节内；扫描失败就按无帧号处理（oracle fixture 有 `ts]Channel:` 无帧号形式）
        let end = (p + 9).min(line.len());
        for i in (p + 1)..end {
            if line[i] == b']' {
                p = i + 1;
                break;
            }
        }
    }
    if line.get(p) != Some(&b'L') {
        // 非 `L` 开头 channel：oracle 测试 fixture 的 `[ts] Monster::RealOnDead ...` 裸行
        // 与未来可能的异常行，用原 regex 兜底保证召回。
        return pre.is_match(line);
    }
    let end = (p + 48).min(line.len());
    let Some(off) = memchr::memchr(b':', &line[p..end]) else {
        return pre.is_match(line);
    };
    let colon = p + off;
    pre_filter_channel(&line[p..colon], line, colon)
}

/// 白名单 channel 内按归属关键字匹配；白名单外（`L` 开头）直接 false。
/// 多关键字通道（LogTemp/LogUnLua/LogMonster）用一次 regex 多字面量 SIMD 扫描，
/// 比逐关键字 memmem 链快约 5 倍（实测 1.7GB 日志：memmem 链 5.8s vs regex 1.1s）。
fn pre_filter_channel(chan: &[u8], line: &[u8], _colon: usize) -> bool {
    use memchr::memmem::find;
    static RE_TEMP: OnceLock<regex::bytes::Regex> = OnceLock::new();
    static RE_UNLUA: OnceLock<regex::bytes::Regex> = OnceLock::new();
    static RE_MONSTER: OnceLock<regex::bytes::Regex> = OnceLock::new();
    let re_temp = RE_TEMP.get_or_init(|| {
        regex::bytes::Regex::new(
            r"CreateAIUnit Type Monster|CreateUnitSuccess|预加载副本战斗资源|打中位置|Character Name: BP_|ACharacterBase::Start RealUseSkill|SoloRaidComponent:Init|OnEnterHardBoss|bEnableShippingLog",
        )
        .expect("LogTemp 预过滤正则必须有效")
    });
    match chan {
        b"LogTemp" => re_temp.is_match(line),
        b"LogUnLua" => RE_UNLUA
            .get_or_init(|| {
                regex::bytes::Regex::new(
                    r"CalculateMVP|OnDungeonFinish, DungeonId is|DungeonSettlement: OnLoaded|EnterDungeon callback|SystemGuide EnterDungeonEvent|RealOnDungeonFinish|WBP_MainBar_C:Set|RefreshRoleSkillButton|OnRewardRateUpdate|OnEnterHardBoss|CurrentRegionId is|BattleNum =|Character Name: BP_",
                )
                .expect("LogUnLua 预过滤正则必须有效")
            })
            .is_match(line),
        b"LogMonster" => RE_MONSTER
            .get_or_init(|| {
                regex::bytes::Regex::new(
                    r"MonsterDeadAnimationEnd|Monster::RealOnDead|CurrentModelId is|PlayDeadAnimation",
                )
                .expect("LogMonster 预过滤正则必须有效")
            })
            .is_match(line),
        // `LogEMMonsterSpawn` channel 名本身包含 `EMMonsterSpawn` 关键字,必定命中;
        // `LogMonsterSpawn` 不含,需要扫 body。样本日志里 `[EMMonsterSpawn]` 标记出现在 body 开头。
        b"LogEMMonsterSpawn" => true,
        b"LogMonsterSpawn" => find(line, b"EMMonsterSpawn").is_some(),
        b"LogGameMode" => {
            find(line, b"InitDungeonComponent").is_some()
                || find(line, b"EnterDungeon callback").is_some()
        }
        b"LogWC" => find(line, b"LevelId :").is_some(),
        b"LogSnowMoon" => find(line, b"MapLevelName is").is_some(),
        b"LogTaskbarReward" => {
            find(line, b"SendTaskbarDungeonStatus").is_some()
                || find(line, b"LogTaskbarReward: DispatchJson:").is_some()
        }
        b"LogRift" => find(line, b"RiftComponent:").is_some(),
        // `LogInit: Command Line` 关键字横跨 channel 名本身, 需要扫整行
        b"LogInit" => find(line, b"LogInit: Command Line").is_some(),
        _ => false,
    }
}

/* ---------- 完整行缓冲 ---------- */

/// 只产出以 `\n` 结尾的完整行；首行去 BOM、行尾去 CR，超长行（>1MB）整行丢弃。
struct LineBuffer {
    buf: Vec<u8>,
    discarding: bool,
    first: bool,
}

impl LineBuffer {
    fn new() -> Self {
        Self {
            buf: Vec::new(),
            discarding: false,
            first: true,
        }
    }

    fn reset(&mut self) {
        self.buf.clear();
        self.discarding = false;
        self.first = true;
    }

    /// 追加字节并收集完整行的字节区间（相对当前 buf，CR/BOM 已处理）。
    /// 返回（本次结束的行数，可压缩的字节数）；调用方消费完区间后再 compact。
    fn push(&mut self, bytes: &[u8], out: &mut Vec<Range<usize>>) -> (usize, usize) {
        self.buf.extend_from_slice(bytes);
        let mut index = 0usize;
        let mut completed = 0usize;
        while index < self.buf.len() {
            if self.discarding {
                if let Some(offset) = memchr::memchr(b'\n', &self.buf[index..]) {
                    index += offset + 1;
                    self.discarding = false;
                } else {
                    index = self.buf.len();
                }
                continue;
            }
            let Some(offset) = memchr::memchr(b'\n', &self.buf[index..]) else {
                if self.buf.len() - index > MAX_LINE_BYTES {
                    self.discarding = true;
                    self.first = false;
                    completed += 1;
                    index = self.buf.len();
                }
                break;
            };
            let end = index + offset;
            let mut line_end = end;
            if line_end > index && self.buf[line_end - 1] == b'\r' {
                line_end -= 1;
            }
            let mut line_start = index;
            index = end + 1;
            completed += 1;
            if line_end - line_start > MAX_LINE_BYTES {
                self.first = false;
                continue;
            }
            if self.first {
                self.first = false;
                if self.buf[line_start..line_end].starts_with(&[0xEF, 0xBB, 0xBF]) {
                    line_start += 3;
                }
            }
            out.push(line_start..line_end);
        }
        (completed, index)
    }

    /// 把区间解码为文本；合法 UTF-8 保持借用，仅非法字节生成修复文本。
    fn text(&self, range: Range<usize>) -> Cow<'_, str> {
        String::from_utf8_lossy(&self.buf[range])
    }

    /// 丢弃已处理的前缀，保留跨块半行。
    fn compact(&mut self, consumed: usize) {
        if consumed > 0 {
            self.buf.drain(..consumed);
        }
    }
}

/* ---------- 会话与线程 ---------- */

struct SharedRun {
    source_id: String,
    generation: AtomicU64,
    index: Mutex<Option<Arc<IndexedLog>>>,
    stop: AtomicBool,
    status: Mutex<LogAnalysisStatus>,
}

struct RunHandle {
    shared: Arc<SharedRun>,
    handle: Option<JoinHandle<()>>,
}

/// 由 `lib.rs` 通过 `app.manage` 注入，跨命令共享当前监听会话。
#[derive(Default)]
pub struct LogAnalysisState {
    inner: Mutex<Option<RunHandle>>,
}

/// 启动日志监听：先停旧会话，再开独立线程从指定位置 tail。
#[tauri::command]
pub async fn log_analysis_start(
    app: AppHandle,
    state: tauri::State<'_, LogAnalysisState>,
    path: String,
    from_start: bool,
) -> Result<LogAnalysisStartInfo, String> {
    let metadata = fs::metadata(&path).map_err(|_| format!("日志文件不存在: {path}"))?;
    if !metadata.is_file() {
        return Err(format!("日志文件不存在: {path}"));
    }

    let file_size = metadata.len();
    let source_id = uuid::Uuid::new_v4().to_string();
    let mode = if from_start && file_size >= LARGE_FILE_BYTES {
        "indexed"
    } else {
        "full"
    };
    let started_at = now_unix_seconds();
    let start_pos = if from_start { 0 } else { file_size };
    let fallback_t = fallback_timestamp(from_start, started_at);

    let previous = state
        .inner
        .lock()
        .map_err(|_| "日志分析状态锁已损坏".to_string())?
        .take();
    if let Some(run) = previous {
        stop_run(run);
    }

    let shared = Arc::new(SharedRun {
        source_id: source_id.clone(),
        generation: AtomicU64::new(1),
        index: Mutex::new(None),
        stop: AtomicBool::new(false),
        status: Mutex::new(LogAnalysisStatus {
            source_id: source_id.clone(),
            generation: 1,
            mode: mode.into(),
            phase: if mode == "indexed" {
                "indexing"
            } else {
                "live"
            }
            .into(),
            running: true,
            path: Some(path.clone()),
            bytes_read: start_pos,
            lines_read: 0,
            file_size,
            started_at: Some(started_at),
            error: None,
        }),
    });
    let thread_shared = shared.clone();
    let thread_app = app.clone();
    let thread_path = path.clone();
    let handle = thread::Builder::new()
        .name("log-analysis-tail".to_string())
        .spawn(move || {
            run_tail(
                thread_app,
                thread_path,
                start_pos,
                fallback_t,
                thread_shared,
            )
        })
        .map_err(|err| format!("启动日志分析线程失败: {err}"))?;

    *state
        .inner
        .lock()
        .map_err(|_| "日志分析状态锁已损坏".to_string())? = Some(RunHandle {
        shared,
        handle: Some(handle),
    });

    let _ = app.emit(
        EVENT_LIFECYCLE,
        LifecyclePayload {
            source_id: source_id.clone(),
            generation: 1,
            state: "started",
            path: Some(path.clone()),
            reason: None,
            message: None,
        },
    );

    Ok(LogAnalysisStartInfo {
        source_id,
        generation: 1,
        mode: mode.into(),
        path,
        file_size,
        from_start,
        started_at,
    })
}

/// 停止当前监听会话；线程在收到停止信号后会先 flush 尾包再退出。
#[tauri::command]
pub fn log_analysis_stop(state: tauri::State<'_, LogAnalysisState>) -> Result<(), String> {
    let mut inner = state
        .inner
        .lock()
        .map_err(|_| "日志分析状态锁已损坏".to_string())?;
    if let Some(run) = inner.as_mut() {
        run.shared.stop.store(true, Ordering::SeqCst);
        if let Ok(mut status) = run.shared.status.lock() {
            status.running = false;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn log_analysis_index(
    state: tauri::State<'_, LogAnalysisState>,
    source_id: String,
    generation: u64,
) -> Result<Option<LogIndexSnapshot>, String> {
    let shared = find_log_source(&state, &source_id, generation)?;
    let index = shared
        .index
        .lock()
        .map_err(|_| "日志索引状态锁已损坏".to_string())?;
    Ok(index.as_ref().map(|index| index.snapshot.clone()))
}

#[tauri::command]
pub async fn log_analysis_read_session(
    state: tauri::State<'_, LogAnalysisState>,
    source_id: String,
    generation: u64,
    session_id: String,
) -> Result<LogSessionDetail, String> {
    let shared = find_log_source(&state, &source_id, generation)?;
    let index = shared
        .index
        .lock()
        .map_err(|_| "日志索引状态锁已损坏".to_string())?
        .clone()
        .ok_or_else(|| "日志索引尚未就绪".to_string())?;
    let detail = tauri::async_runtime::spawn_blocking(move || index.detail(&session_id))
        .await
        .map_err(|e| e.to_string())??;
    find_log_source(&state, &source_id, generation)?;
    Ok(detail)
}

fn find_log_source(
    state: &LogAnalysisState,
    source_id: &str,
    generation: u64,
) -> Result<Arc<SharedRun>, String> {
    let inner = state
        .inner
        .lock()
        .map_err(|_| "日志分析状态锁已损坏".to_string())?;
    let shared = inner
        .as_ref()
        .map(|run| run.shared.clone())
        .ok_or_else(|| "日志索引已失效".to_string())?;
    if shared.source_id != source_id || shared.generation.load(Ordering::SeqCst) != generation {
        return Err("日志索引已失效".into());
    }
    Ok(shared)
}

/// 读取当前监听状态（页面刷新后恢复运行态）。
#[tauri::command]
pub fn log_analysis_status(state: tauri::State<'_, LogAnalysisState>) -> LogAnalysisStatus {
    state
        .inner
        .lock()
        .ok()
        .and_then(|inner| inner.as_ref().map(|run| run.shared.clone()))
        .and_then(|shared| shared.status.lock().ok().map(|status| status.clone()))
        .unwrap_or_else(LogAnalysisStatus::idle)
}

fn stop_run(run: RunHandle) {
    run.shared.stop.store(true, Ordering::SeqCst);
    if let Some(handle) = run.handle {
        let deadline = Instant::now() + STOP_WAIT;
        while !handle.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(2));
        }
    }
}

fn now_unix_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or_default()
}

/// 无时间戳行的兜底时刻：从头回放必须用 0，不能用当前时刻。
/// 日志首行早于开始监听时刻，用当前时刻会把历史事件当成「未来」，
/// 触发前端逐条时间倒退修正并放大偏移，最终撑爆逐秒数组。
fn fallback_timestamp(from_start: bool, started_at: f64) -> f64 {
    if from_start { 0.0 } else { started_at }
}

fn run_tail(app: AppHandle, path: String, start_pos: u64, fallback_t: f64, shared: Arc<SharedRun>) {
    if shared
        .status
        .lock()
        .map(|s| s.mode == "indexed")
        .unwrap_or(false)
    {
        run_indexed(app, path, shared);
        return;
    }
    let mut file = match File::open(&path) {
        Ok(file) => file,
        Err(err) => {
            report_fatal(&app, &shared, &path, format!("无法打开日志文件: {err}"));
            return;
        }
    };
    // 文件游标必须与逻辑偏移对齐：from_start=false 时跳过已有内容，否则新数据会从旧位置重复读取
    if let Err(err) = file.seek(SeekFrom::Start(start_pos)) {
        report_fatal(&app, &shared, &path, format!("无法定位日志文件: {err}"));
        return;
    }
    let metadata = match file.metadata() {
        Ok(metadata) => metadata,
        Err(err) => {
            report_fatal(&app, &shared, &path, format!("无法读取日志文件信息: {err}"));
            return;
        }
    };
    let mut session = TailSession {
        history: HistoryBoundary::new(metadata.len()),
        app,
        path,
        shared,
        file,
        file_id: file_identity(&metadata),
        file_size: metadata.len(),
        pos: start_pos,
        parser: LogParser::new(fallback_t),
        lines: LineBuffer::new(),
        lines_read: 0,
        seq: 1,
        events: Vec::new(),
        last_flush: Instant::now(),
        last_status: Instant::now(),
        missing_since: None,
        finished: false,
    };
    session.sync_status();

    while !session.shared.stop.load(Ordering::Relaxed) {
        session.tick();
        if session.finished {
            break;
        }
        sleep_interruptible(&session.shared, POLL_INTERVAL);
    }
    if !session.finished {
        session.finalize();
    }
}

/// 大文件先扫描稀疏索引，最新三场和历史点击共用范围读取，后续只扫描追加字节。
fn run_indexed(app: AppHandle, path: String, shared: Arc<SharedRun>) {
    let mut scanner = match IndexScanner::new(
        &path,
        &shared.source_id,
        shared.generation.load(Ordering::SeqCst),
    ) {
        Ok(scanner) => scanner,
        Err(error) => {
            report_fatal(&app, &shared, &path, error);
            return;
        }
    };
    let mut initial = true;
    let mut reset_pending = false;
    let mut dirty = false;
    let mut last_publish = Instant::now();
    let mut last_status = Instant::now() - STATUS_INTERVAL;
    let mut missing_since = None;
    let mut seq = 1;
    let mut published_context_len = 0;
    let mut published_context_version = 0;
    let mut published_revision = 0;
    let mut published_details = std::collections::HashMap::new();
    while !shared.stop.load(Ordering::Relaxed) {
        let metadata = match fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) => {
                let since = *missing_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= MISSING_TOLERANCE {
                    report_fatal(&app, &shared, &path, error.to_string());
                    return;
                }
                sleep_interruptible(&shared, POLL_INTERVAL);
                continue;
            }
        };
        missing_since = None;
        if reset_pending || scanner.replaced(&metadata) {
            reset_pending = false;
            let generation = shared.generation.fetch_add(1, Ordering::SeqCst) + 1;
            if let Ok(mut index) = shared.index.lock() {
                *index = None;
            }
            if let Ok(mut status) = shared.status.lock() {
                status.generation = generation;
                status.phase = "indexing".into();
                status.bytes_read = 0;
                status.lines_read = 0;
                status.file_size = metadata.len();
            }
            let _ = app.emit(
                EVENT_LIFECYCLE,
                LifecyclePayload {
                    source_id: shared.source_id.clone(),
                    generation,
                    state: "reset",
                    path: Some(path.clone()),
                    reason: Some("replacedOrTruncated".into()),
                    message: None,
                },
            );
            scanner = match IndexScanner::new(&path, &shared.source_id, generation) {
                Ok(scanner) => scanner,
                Err(error) => {
                    report_fatal(&app, &shared, &path, error);
                    return;
                }
            };
            initial = true;
            published_context_len = 0;
            published_context_version = 0;
            published_revision = 0;
            published_details.clear();
        }
        let limit = if initial {
            shared
                .status
                .lock()
                .map(|s| s.file_size.min(metadata.len()))
                .unwrap_or(metadata.len())
        } else {
            metadata.len()
        };
        let mut progress = |bytes, lines| {
            if let Ok(mut status) = shared.status.lock() {
                status.bytes_read = bytes;
                status.lines_read = lines;
                status.file_size = limit;
            }
            if last_status.elapsed() >= STATUS_INTERVAL {
                last_status = Instant::now();
                if let Ok(status) = shared.status.lock() {
                    let _ = app.emit(EVENT_STATUS, status.clone());
                }
            }
        };
        let result = if initial {
            scanner.scan_history(limit, &shared.stop, &mut progress)
        } else {
            scanner.scan(limit, &shared.stop, &mut progress)
        };
        match result {
            Ok(changed) => dirty |= changed,
            Err(error) => {
                if shared.stop.load(Ordering::Relaxed) {
                    break;
                }
                if fs::metadata(&path)
                    .map(|m| scanner.replaced(&m) || m.len() < limit)
                    .unwrap_or(true)
                {
                    reset_pending = true;
                    dirty = false;
                    scanner.live_events.clear();
                    continue;
                }
                report_fatal(&app, &shared, &path, error);
                return;
            }
        }
        if shared.stop.load(Ordering::Relaxed) {
            break;
        }
        if fs::metadata(&path)
            .map(|m| scanner.replaced(&m) || m.len() < limit)
            .unwrap_or(true)
        {
            reset_pending = true;
            dirty = false;
            scanner.live_events.clear();
            continue;
        }
        if !scanner.live_events.is_empty() {
            let events = mem::take(&mut scanner.live_events);
            for events in events.chunks(MAX_BATCH_EVENTS) {
                let _ = app.emit(
                    EVENT_BATCH,
                    LogBatch {
                        source_id: shared.source_id.clone(),
                        generation: shared.generation.load(Ordering::SeqCst),
                        historical: false,
                        seq,
                        events: events.to_vec(),
                        bytes_read: scanner.pos,
                        lines_read: scanner.lines_read,
                        file_size: limit,
                        eof: scanner.pos >= limit,
                    },
                );
                seq += 1;
            }
        }
        if initial || (dirty && last_publish.elapsed() >= STATUS_INTERVAL) {
            let index = Arc::new(scanner.finish());
            if let Ok(mut state) = shared.index.lock() {
                *state = Some(index.clone());
            }
            if let Ok(mut status) = shared.status.lock() {
                status.phase = "loadingRecent".into();
            }
            emit_index_update(
                &app,
                &index.snapshot,
                initial,
                published_context_len,
                published_context_version,
                published_revision,
            );
            published_context_len = index.snapshot.context.events.len();
            published_context_version = index.snapshot.context_version;
            published_revision = index.snapshot.revision;
            let first = index.snapshot.sessions.len().saturating_sub(3);
            for session in &index.snapshot.sessions[first..] {
                if shared.stop.load(Ordering::Relaxed) {
                    break;
                }
                let version = session.version;
                if published_details.get(&session.session_id) == Some(&version) {
                    continue;
                }
                match index.detail(&session.session_id) {
                    Ok(detail) => {
                        let _ = app.emit(EVENT_DETAIL, detail);
                        published_details.insert(session.session_id.clone(), version);
                    }
                    Err(error) => {
                        if fs::metadata(&path)
                            .map(|m| scanner.replaced(&m))
                            .unwrap_or(true)
                        {
                            break;
                        }
                        report_fatal(&app, &shared, &path, error);
                        return;
                    }
                }
            }
            if let Ok(mut status) = shared.status.lock() {
                status.phase = "live".into();
            }
            scanner.live = true;
            initial = false;
            dirty = false;
            last_publish = Instant::now();
        }
        if last_status.elapsed() >= STATUS_INTERVAL {
            last_status = Instant::now();
            if let Ok(status) = shared.status.lock() {
                let _ = app.emit(EVENT_STATUS, status.clone());
            }
        }
        sleep_interruptible(&shared, POLL_INTERVAL);
    }
    if dirty && !initial {
        let index = Arc::new(scanner.finish());
        if let Ok(mut state) = shared.index.lock() {
            *state = Some(index.clone());
        }
        emit_index_update(
            &app,
            &index.snapshot,
            false,
            published_context_len,
            published_context_version,
            published_revision,
        );
    }
    if !scanner.live_events.is_empty() {
        let events = mem::take(&mut scanner.live_events);
        for events in events.chunks(MAX_BATCH_EVENTS) {
            let _ = app.emit(
                EVENT_BATCH,
                LogBatch {
                    source_id: shared.source_id.clone(),
                    generation: shared.generation.load(Ordering::SeqCst),
                    historical: false,
                    seq,
                    events: events.to_vec(),
                    bytes_read: scanner.pos,
                    lines_read: scanner.lines_read,
                    file_size: scanner.pos,
                    eof: true,
                },
            );
            seq += 1;
        }
    }
    if let Ok(mut status) = shared.status.lock() {
        status.running = false;
    }
    let _ = app.emit(
        EVENT_LIFECYCLE,
        LifecyclePayload {
            source_id: shared.source_id.clone(),
            generation: shared.generation.load(Ordering::SeqCst),
            state: "stopped",
            path: Some(path),
            reason: None,
            message: None,
        },
    );
}

fn emit_index_update(
    app: &AppHandle,
    snapshot: &LogIndexSnapshot,
    initial: bool,
    published_len: usize,
    previous_version: u64,
    previous_revision: u64,
) {
    if initial {
        let _ = app.emit(EVENT_INDEX, snapshot);
    } else {
        let update = LogIndexSnapshot {
            source_id: snapshot.source_id.clone(),
            generation: snapshot.generation,
            context_version: snapshot.context_version,
            revision: snapshot.revision,
            sessions: snapshot.sessions.clone(),
            context: index::LogAnalysisContext {
                events: snapshot.context.events[published_len..].to_vec(),
                skills: snapshot.context.skills.clone(),
            },
            append_context: true,
            previous_context_version: Some(previous_version),
            previous_revision: Some(previous_revision),
        };
        let _ = app.emit(EVENT_INDEX, update);
    }
}

fn report_fatal(app: &AppHandle, shared: &SharedRun, path: &str, message: String) {
    if let Ok(mut status) = shared.status.lock() {
        status.running = false;
        status.error = Some(message.clone());
    }
    let _ = app.emit(
        EVENT_LIFECYCLE,
        LifecyclePayload {
            source_id: shared.source_id.clone(),
            generation: shared.generation.load(Ordering::SeqCst),
            state: "error",
            path: Some(path.to_string()),
            reason: None,
            message: Some(message),
        },
    );
}

fn sleep_interruptible(shared: &SharedRun, total: Duration) {
    let step = Duration::from_millis(20);
    let started = Instant::now();
    while !shared.stop.load(Ordering::Relaxed) {
        let elapsed = started.elapsed();
        if elapsed >= total {
            break;
        }
        thread::sleep(step.min(total - elapsed));
    }
}

struct TailSession {
    history: HistoryBoundary,
    app: AppHandle,
    path: String,
    shared: Arc<SharedRun>,
    file: File,
    file_id: Option<(u64, u64)>,
    file_size: u64,
    pos: u64,
    parser: LogParser,
    lines: LineBuffer,
    lines_read: u64,
    seq: u64,
    events: Vec<LogEvent>,
    last_flush: Instant,
    last_status: Instant,
    missing_since: Option<Instant>,
    finished: bool,
}

impl TailSession {
    fn tick(&mut self) {
        let metadata = match fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(err) => {
                let since = *self.missing_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= MISSING_TOLERANCE {
                    self.fail(format!("日志文件不可访问: {err}"));
                }
                return;
            }
        };
        self.missing_since = None;
        let len = metadata.len();
        let identity = file_identity(&metadata);
        let replaced = matches!(
            (&self.file_id, &identity),
            (Some(previous), Some(current)) if previous != current
        );
        if replaced || len < self.pos {
            let reason = if replaced { "replaced" } else { "truncated" };
            if !self.reset_tracking(reason, len, identity) {
                return;
            }
        } else {
            self.file_size = len;
        }
        if self.file_size > self.pos {
            self.read_available(self.file_size);
        }
        if !self.finished {
            self.maybe_flush();
            self.maybe_status();
        }
    }

    fn reset_tracking(&mut self, reason: &str, len: u64, identity: Option<(u64, u64)>) -> bool {
        let mut file = match File::open(&self.path) {
            Ok(file) => file,
            Err(_) => {
                self.missing_since.get_or_insert_with(Instant::now);
                return false;
            }
        };
        if file.seek(SeekFrom::Start(0)).is_err() {
            self.missing_since.get_or_insert_with(Instant::now);
            return false;
        }
        self.file = file;
        self.file_id = identity;
        self.file_size = len;
        self.pos = 0;
        self.history.reset();
        self.lines_read = 0;
        self.parser.reset();
        self.lines.reset();
        let generation = self.shared.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut status) = self.shared.status.lock() {
            status.generation = generation;
        }
        self.sync_status();
        self.emit_lifecycle("reset", Some(reason), None);
        true
    }

    fn read_available(&mut self, limit: u64) {
        let mut chunk = vec![0u8; READ_CHUNK_BYTES];
        let mut ranges = Vec::new();
        let mut remaining = limit.saturating_sub(self.pos);
        while remaining > 0 && !self.shared.stop.load(Ordering::Relaxed) {
            let want = remaining.min(chunk.len() as u64) as usize;
            match self.file.read(&mut chunk[..want]) {
                Ok(0) => break,
                Ok(read) => {
                    self.pos += read as u64;
                    remaining = remaining.saturating_sub(read as u64);
                    ranges.clear();
                    let (completed, consumed) = self.lines.push(&chunk[..read], &mut ranges);
                    self.lines_read += completed as u64;
                    for range in ranges.drain(..) {
                        // text 借用 line buffer；解析结果已拥有字段，块结束后即可安全 flush
                        {
                            let text = self.lines.text(range);
                            self.parser.feed_line_into(text.as_ref(), &mut self.events);
                        }
                        if self.events.len() >= MAX_BATCH_EVENTS {
                            self.flush();
                        }
                    }
                    self.lines.compact(consumed);
                    self.sync_status();
                }
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) => {
                    self.fail(format!("读取日志文件失败: {err}"));
                    break;
                }
            }
        }
    }

    fn flush(&mut self) {
        if self.events.is_empty() {
            self.last_flush = Instant::now();
            return;
        }
        let batch = LogBatch {
            source_id: self.shared.source_id.clone(),
            generation: self.shared.generation.load(Ordering::SeqCst),
            historical: self.history.contains(self.pos),
            seq: self.seq,
            events: mem::take(&mut self.events),
            bytes_read: self.pos,
            lines_read: self.lines_read,
            file_size: self.file_size,
            eof: self.pos >= self.file_size,
        };
        self.seq += 1;
        self.last_flush = Instant::now();
        self.sync_status();
        let _ = self.app.emit(EVENT_BATCH, batch);
    }

    fn maybe_flush(&mut self) {
        if !self.events.is_empty() && self.last_flush.elapsed() >= FLUSH_INTERVAL {
            self.flush();
        }
    }

    fn maybe_status(&mut self) {
        if self.last_status.elapsed() < STATUS_INTERVAL {
            return;
        }
        self.last_status = Instant::now();
        self.sync_status();
        let payload = self
            .shared
            .status
            .lock()
            .map(|status| status.clone())
            .unwrap_or_else(|_| LogAnalysisStatus::idle());
        let _ = self.app.emit(EVENT_STATUS, payload);
    }

    fn sync_status(&self) {
        if let Ok(mut status) = self.shared.status.lock() {
            status.running = !self.finished && !self.shared.stop.load(Ordering::Relaxed);
            status.bytes_read = self.pos;
            status.lines_read = self.lines_read;
            status.file_size = self.file_size;
        }
    }

    fn emit_lifecycle(&self, state: &'static str, reason: Option<&str>, message: Option<&str>) {
        let _ = self.app.emit(
            EVENT_LIFECYCLE,
            LifecyclePayload {
                source_id: self.shared.source_id.clone(),
                generation: self.shared.generation.load(Ordering::SeqCst),
                state,
                path: Some(self.path.clone()),
                reason: reason.map(str::to_string),
                message: message.map(str::to_string),
            },
        );
    }

    fn finalize(&mut self) {
        self.flush();
        if let Ok(mut status) = self.shared.status.lock() {
            status.running = false;
        }
        self.emit_lifecycle("stopped", None, None);
    }

    fn fail(&mut self, message: String) {
        if self.finished {
            return;
        }
        self.finished = true;
        self.flush();
        if let Ok(mut status) = self.shared.status.lock() {
            status.running = false;
            status.error = Some(message.clone());
        }
        self.emit_lifecycle("error", None, Some(&message));
    }
}

#[cfg(windows)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::windows::fs::MetadataExt;
    // 卷序列号 / 文件索引的 std 接口仍不稳定，用「创建时间」判断文件是否被重建；
    // 单纯追加写入不会改变创建时间，日志轮转生成的新文件会。
    Some((metadata.creation_time(), 0))
}

#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(any(windows, unix)))]
fn file_identity(_metadata: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotation_resets_historical_replay_boundary() {
        let mut history = HistoryBoundary::new(64 * 1024 * 1024);
        assert!(history.contains(100));
        history.reset();
        assert!(!history.contains(100));
        assert!(!history.contains(1));
    }

    const TS: &str = "[2026.11.21-09.48.38:832][171]";

    fn line(body: &str) -> String {
        format!("{TS}{body}")
    }

    fn event(parser: &mut LogParser, source: &str) -> LogEvent {
        let mut events = parser.feed_line(source);
        assert_eq!(events.len(), 1, "应产出 1 条事件: {source}");
        events.remove(0)
    }

    fn no_event(parser: &mut LogParser, source: &str) {
        let events = parser.feed_line(source);
        assert!(events.is_empty(), "不应产出事件: {source} -> {events:?}");
    }

    fn t_of(event: &LogEvent) -> f64 {
        match event {
            LogEvent::Cmd { t, .. }
            | LogEvent::Diag { t, .. }
            | LogEvent::DunEnter { t, .. }
            | LogEvent::EnterGuide { t, .. }
            | LogEvent::DunInit { t, .. }
            | LogEvent::SoloFloor { t, .. }
            | LogEvent::SoloInit { t, .. }
            | LogEvent::Level { t, .. }
            | LogEvent::Map { t, .. }
            | LogEvent::Taskbar { t, .. }
            | LogEvent::HbEnter { t, .. }
            | LogEvent::Region { t, .. }
            | LogEvent::Vote { t, .. }
            | LogEvent::Preload { t, .. }
            | LogEvent::UnitCreate { t, .. }
            | LogEvent::AiCreate { t, .. }
            | LogEvent::Spawn { t, .. }
            | LogEvent::Death { t, .. }
            | LogEvent::DeathLoc { t, .. }
            | LogEvent::RealDead { t, .. }
            | LogEvent::DeadDetail { t, .. }
            | LogEvent::Reason { t, .. }
            | LogEvent::Alive { t, .. }
            | LogEvent::Quota { t, .. }
            | LogEvent::Team { t, .. }
            | LogEvent::Mvp { t, .. }
            | LogEvent::MvpMeta { t, .. }
            | LogEvent::Factor { t, .. }
            | LogEvent::Settle { t, .. }
            | LogEvent::Finish { t, .. }
            | LogEvent::Reward { t, .. }
            | LogEvent::RewardRate { t, .. }
            | LogEvent::Hit { t, .. }
            | LogEvent::EidInit { t, .. }
            | LogEvent::Skill { t, .. }
            | LogEvent::PanelSkill { t, .. }
            | LogEvent::SlotSet { t, .. }
            | LogEvent::SlotName { t, .. }
            | LogEvent::SlotEn { t, .. }
            | LogEvent::SlotText { t, .. }
            | LogEvent::RiftInit { t }
            | LogEvent::RiftTimer { t, .. }
            | LogEvent::RiftEnterRoom { t, .. }
            | LogEvent::RiftSpawn { t, .. }
            | LogEvent::RiftClear { t, .. }
            | LogEvent::RiftTotal { t }
            | LogEvent::RiftBossPick { t, .. }
            | LogEvent::RiftBossActive { t, .. }
            | LogEvent::RiftBossDead { t } => *t,
        }
    }

    #[test]
    fn timestamp_uses_utc_encoded_unix_seconds() {
        let mut parser = LogParser::new(0.0);
        let event = event(
            &mut parser,
            "[2024.01.01-00.00.00:000]LogTemp: CreateUnitSuccess  Eid: 1  UnitId: 2  UnitType: Monster  Loc: 1.0 2.0 3.0",
        );
        assert!((t_of(&event) - 1_704_067_200.0).abs() < 1e-6);
    }

    #[test]
    fn timestamp_crosses_midnight_monotonically() {
        let mut parser = LogParser::new(0.0);
        let first = event(
            &mut parser,
            "[2026.11.21-23.59.59:999]LogMonster: Monster BP_Mon_Gr_Piaofu_C_1 CurrentModelId is 420101 BirthTime is -1.0",
        );
        let second = event(
            &mut parser,
            "[2026.11.22-00.00.00:001]LogMonster: Monster BP_Mon_Gr_Piaofu_C_2 CurrentModelId is 420101 BirthTime is -1.0",
        );
        assert!(t_of(&second) > t_of(&first));
        assert!((t_of(&second) - t_of(&first) - 0.002).abs() < 1e-6);
    }

    #[test]
    fn failed_timestamp_capture_does_not_reuse_stale_groups() {
        let mut parser = LogParser::new(1234.5);
        parser.feed_line("[2024.01.01-00.00.00:000]LogTemp: noise");
        // 全角数字与非法月份都不应命中；复用 CaptureLocations 不能留下上一行的捕获位置
        parser.feed_line("[２０２４.０１.０１-００.００.００:０００]LogTemp: noise");
        parser.feed_line("[2024.01.XX-00.00.00:000]LogTemp: noise");
        let inherited = parser.feed_line("LogInit: Command Line: fixture");
        assert!(matches!(inherited.as_slice(), [LogEvent::Cmd { t, .. }] if *t == 1_704_067_200.0));
        let next = parser.feed_line("[2024.01.02-00.00.00:001]LogInit: Command Line: fixture");
        assert!(
            matches!(next.as_slice(), [LogEvent::Cmd { t, .. }] if (*t - 1_704_153_600.001).abs() < 1e-6)
        );
    }

    #[test]
    fn reset_clears_time_state_without_stale_capture_inheritance() {
        let mut parser = LogParser::new(1234.5);
        parser.feed_line("[2024.01.01-00.00.00:000]LogTemp: noise");
        parser.reset();
        let out = parser.feed_line("LogInit: Command Line: fixture");
        assert!(matches!(out.as_slice(), [LogEvent::Cmd { t, .. }] if *t == 1234.5));
    }

    #[test]
    fn untimestamped_lines_inherit_previous_timestamp() {
        let mut parser = LogParser::new(500.0);
        let first = event(
            &mut parser,
            &line(
                "LogTemp: CreateUnitSuccess  Eid: 8  UnitId: 90001  UnitType: Mechanism  Loc: 1.0 2.0 3.0",
            ),
        );
        let second = event(
            &mut parser,
            "LogTemp: CreateUnitSuccess  Eid: 9  UnitId: 90002  UnitType: Mechanism  Loc: 4.0 5.0 6.0",
        );
        assert_eq!(t_of(&first), t_of(&second));

        let mut fresh = LogParser::new(1234.5);
        let fallback = event(
            &mut fresh,
            "LogInit: Command Line:  -EnableShippingLog -LogTimes -LogFiles",
        );
        assert_eq!(t_of(&fallback), 1234.5);
    }

    #[test]
    fn parses_death_family() {
        let mut parser = LogParser::new(0.0);

        match event(
            &mut parser,
            &line(
                "LogMonster: MonsterDeadAnimationEnd. Monster BP_Boss_Kuxiu_C_2147463516 Eid 2 CreateType is StaticCreator CreatorId is 1001.",
            ),
        ) {
            LogEvent::Death {
                bp,
                obj_id,
                eid,
                create_type,
                creator_id,
                ..
            } => {
                assert_eq!(bp, "BP_Boss_Kuxiu");
                assert_eq!(obj_id, 2147463516);
                assert_eq!(eid, 2);
                assert_eq!(create_type, "StaticCreator");
                assert_eq!(creator_id, 1001);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogMonster: MonsterDeadAnimationEnd. Monster BP_Baiheng_Summoned_C_2147456332 Eid 33 CreateType is  CreatorId is 0.",
            ),
        ) {
            LogEvent::Death {
                bp,
                obj_id,
                eid,
                create_type,
                creator_id,
                ..
            } => {
                assert_eq!(bp, "BP_Baiheng_Summoned");
                assert_eq!(obj_id, 2147456332);
                assert_eq!(eid, 33);
                assert_eq!(create_type, "");
                assert_eq!(creator_id, 0);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogMonster: MonsterDeadAnimationEnd. DamageCauserLocation=X=757.832 Y=-1497.145 Z=-972.948 DeadForce=0.000000",
            ),
        ) {
            LogEvent::DeathLoc { x, y, z, .. } => {
                assert!((x - 757.832).abs() < 1e-6);
                assert!((y + 1497.145).abs() < 1e-6);
                assert!((z + 972.948).abs() < 1e-6);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogMonster: Display: Monster::RealOnDead BP_Boss_Kuxiu_C_2147463516, 2"),
        ) {
            LogEvent::RealDead {
                bp,
                obj_id,
                dead_type,
                ..
            } => {
                assert_eq!(bp, "BP_Boss_Kuxiu");
                assert_eq!(obj_id, 2147463516);
                assert_eq!(dead_type, Some(2));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogMonster: PlayDeadAnimation. Monster BP_Baiheng_Summoned_C_2147456332 Eid 33 CreateType is  CreatorId is 0.bDeadHitDisable=False",
            ),
        ) {
            LogEvent::DeadDetail {
                bp,
                eid,
                create_type,
                creator_id,
                ..
            } => {
                assert_eq!(bp, "BP_Baiheng_Summoned");
                assert_eq!(eid, 33);
                assert_eq!(create_type, "");
                assert_eq!(creator_id, 0);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogMonster: PlayDeadAnimation. Monster BP_Boss_Kuxiu_C_2147463516 Eid 2 CreateType is StaticCreator CreatorId is 1001.bDeadHitDisable=False",
            ),
        ) {
            LogEvent::DeadDetail {
                bp,
                obj_id,
                eid,
                create_type,
                creator_id,
                ..
            } => {
                assert_eq!(bp, "BP_Boss_Kuxiu");
                assert_eq!(obj_id, 2147463516);
                assert_eq!(eid, 2);
                assert_eq!(create_type, "StaticCreator");
                assert_eq!(creator_id, 1001);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogMonster: Monster BP_Boss_Kuxiu_C_2147463516 PlayDeadAnimation. DeathReason is Damage.",
            ),
        ) {
            LogEvent::Reason {
                bp, obj_id, reason, ..
            } => {
                assert_eq!(bp, "BP_Boss_Kuxiu");
                assert_eq!(obj_id, 2147463516);
                assert_eq!(reason, "Damage");
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_spawn_pipeline() {
        let mut parser = LogParser::new(0.0);

        match event(
            &mut parser,
            &line(
                "LogTemp: CreateUnitSuccess  Eid: 2  UnitId: 8513605  UnitType: Monster  Loc: -660.000000 -670.000000 -915.000000",
            ),
        ) {
            LogEvent::UnitCreate {
                eid,
                unit_id,
                unit_type,
                x,
                y,
                z,
                ..
            } => {
                assert_eq!(eid, 2);
                assert_eq!(unit_id, 8513605);
                assert_eq!(unit_type, "Monster");
                assert!((x + 660.0).abs() < 1e-6);
                assert!((y + 670.0).abs() < 1e-6);
                assert!((z + 915.0).abs() < 1e-6);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogTemp: CreateAIUnit Type Monster, UnitId 8513605, Eid 2"),
        ) {
            LogEvent::AiCreate { unit_id, eid, .. } => {
                assert_eq!((unit_id, eid), (8513605, 2));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogMonster: Monster BP_Yuming_Summoned_C_2147453933 CurrentModelId is 420101 BirthTime is -1.000000 NeedPlayBirthMontage.",
            ),
        ) {
            LogEvent::Spawn {
                bp,
                obj_id,
                model_id,
                ..
            } => {
                assert_eq!(bp, "BP_Yuming_Summoned");
                assert_eq!(obj_id, 2147453933);
                assert_eq!(model_id, 420101);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogEMMonsterSpawn: CalcTeamNeedSpawnMonsterInfos UnitSpawnId: 7 TotalNeed: 10 MembersNum: 3 ExpectedSum: 30 AliveSum: 12",
            ),
        ) {
            LogEvent::Alive {
                unit_spawn_id,
                total_need,
                members_num,
                expected_sum,
                alive_sum,
                ..
            } => {
                assert_eq!(
                    (
                        unit_spawn_id,
                        total_need,
                        members_num,
                        expected_sum,
                        alive_sum
                    ),
                    (7, 10, 3, 30, 12)
                );
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogEMMonsterSpawn: 配额对齐 UnitSpawnId: 7 NeedBeforeQuota: 4 QuotaLeft: 2 TotalNeed: 10",
            ),
        ) {
            LogEvent::Quota {
                unit_spawn_id,
                need_before,
                quota_left,
                total_need,
                ..
            } => {
                assert_eq!(
                    (unit_spawn_id, need_before, quota_left, total_need),
                    (7, 4, 2, 10)
                );
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogEMMonsterSpawn: SpawnNextTeam 刷第 2 队 UnitSpawnId: 7 TeamLocs: 5"),
        ) {
            LogEvent::Team {
                index,
                unit_spawn_id,
                team_locs,
                ..
            } => {
                assert_eq!((index, unit_spawn_id, team_locs), (2, 7, 5));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_mvp_settle_and_finish() {
        let mut parser = LogParser::new(0.0);

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \tCalculateMVP PlayerIndex: \t1\tPlayerName: \t维塔\tPlayerDamage: \t83282001920.0\tPlayerScore: \t2.8485642192121",
            ),
        ) {
            LogEvent::Mvp {
                index,
                name,
                damage,
                score,
                ..
            } => {
                assert_eq!(index, 1);
                assert_eq!(name, "维塔");
                assert!((damage - 83_282_001_920.0).abs() < 1.0);
                assert!((score - 2.8485642192121).abs() < 1e-9);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \tCalculateMVP MVPScore: \t2.8485642192121\tMVPIndex\t1\tMVPName\t维塔",
            ),
        ) {
            LogEvent::MvpMeta {
                score, index, name, ..
            } => {
                assert!((score - 2.8485642192121).abs() < 1e-9);
                assert_eq!(index, 1);
                assert_eq!(name, "维塔");
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: nil\t [Debug Log]: \tCalculateMVP MVPFactor:\t1.4661701917648"),
        ) {
            LogEvent::Factor { value, .. } => assert!((value - 1.4661701917648).abs() < 1e-9),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \t[ObjectId('690041EF56DE646A294AD388') Avatar]\tOnDungeonFinish, DungeonId is 40604, IsWin is true, PlayerTime is 71.294860839844, GameTime is 71.465789794922",
            ),
        ) {
            LogEvent::Settle {
                win,
                player_time,
                game_time,
                dungeon_id,
                ..
            } => {
                assert!(win);
                assert_eq!(player_time, Some(71.294860839844));
                assert_eq!(game_time, Some(71.465789794922));
                assert_eq!(dungeon_id, 40604);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \tDungeonSettlement: OnLoaded widget IsWin\ttrue\tPlayerTime\t71.29\tDungeonId\t40604",
            ),
        ) {
            LogEvent::Settle {
                win,
                player_time,
                game_time,
                dungeon_id,
                ..
            } => {
                assert!(win);
                assert_eq!(player_time, Some(71.29));
                assert_eq!(game_time, None);
                assert_eq!(dungeon_id, 40604);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \tDungeonSettlement: OnLoaded widget IsWin\tfalse\tPlayerTime\tnil\tDungeonId\t-1",
            ),
        ) {
            LogEvent::Settle {
                win,
                player_time,
                dungeon_id,
                ..
            } => {
                assert!(!win);
                assert_eq!(player_time, None);
                assert_eq!(dungeon_id, -1);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\tLogicServer_OnDungeonFinish RealOnDungeonFinish\t40604\ttrue\ttable: 1\ttable: 2\t71.294860839844\t71.465789794922",
            ),
        ) {
            LogEvent::Finish {
                dungeon_id,
                ok,
                player_time,
                game_time,
                ..
            } => {
                assert_eq!(dungeon_id, 40604);
                assert!(ok);
                assert_eq!(player_time, Some(71.294860839844));
                assert_eq!(game_time, Some(71.465789794922));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: RealOnDungeonFinish\t40604\ttrue"),
        ) {
            LogEvent::Finish {
                dungeon_id,
                ok,
                player_time,
                game_time,
                ..
            } => {
                assert_eq!(dungeon_id, 40604);
                assert!(ok);
                assert_eq!(player_time, None);
                assert_eq!(game_time, None);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_misc_world_events() {
        let mut parser = LogParser::new(0.0);

        match event(
            &mut parser,
            &line(
                "LogTaskbarReward: Library::SendTaskbarDungeonStatus called: id=40604, status=enter, name=",
            ),
        ) {
            LogEvent::Taskbar {
                id, status, name, ..
            } => {
                assert_eq!(id, 40604);
                assert_eq!(status, "enter");
                assert_eq!(name, "");
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogTaskbarReward: Library::SendTaskbarDungeonStatus called: id=28001, status=enter, name=永恒梦魇·西比尔",
            ),
        ) {
            LogEvent::Taskbar {
                id, status, name, ..
            } => {
                assert_eq!(id, 28001);
                assert_eq!(status, "enter");
                assert_eq!(name, "永恒梦魇·西比尔");
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(&mut parser, &line("LogTemp: OnEnterHardBoss\t3\t5")) {
            LogEvent::HbEnter { boss_id, diff, .. } => {
                assert_eq!((boss_id, diff), (3, 5));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \tLogEMAudioManager Avatr CurrentRegionId is\t101304",
            ),
        ) {
            LogEvent::Region { region_id, .. } => assert_eq!(region_id, 101304),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: nil\tOnRewardRateUpdate\tBonus\t1500"),
        ) {
            LogEvent::RewardRate { kind, value, .. } => {
                assert_eq!(kind, "bonus");
                assert_eq!(value, 1500);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: nil\tOnRewardRateUpdate\tExp\t1500"),
        ) {
            LogEvent::RewardRate { kind, value, .. } => {
                assert_eq!(kind, "exp");
                assert_eq!(value, 1500);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogTemp: 半高：160.000000,打中位置：V(X=-660.00, Y=-670.00, Z=-1062.10),打中目标：SM_Balcony_Ring2,Pawn名字：BP_Boss_Kuxiu_C_2147463516,SurfacePos：V(X=-660.00, Y=-670.00, Z=-915.00)",
            ),
        ) {
            LogEvent::Hit { x, y, z, pawn, .. } => {
                assert!((x + 660.0).abs() < 1e-6);
                assert!((y + 670.0).abs() < 1e-6);
                assert!((z + 1062.10).abs() < 1e-6);
                assert_eq!(pawn.as_deref(), Some("BP_Boss_Kuxiu_C_2147463516"));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogTemp: 打中位置：V(X=1.5, Y=2.5, Z=3.5),打中目标：Actor_6"),
        ) {
            LogEvent::Hit { pawn, .. } => assert_eq!(pawn, None),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogTaskbarReward: DispatchJson: {\"type\":\"reward\",\"id\":14,\"name\":\"赤色残响\",\"rarity\":4,\"count\":2}",
            ),
        ) {
            LogEvent::Reward { json, .. } => {
                assert!(json.contains("\"type\":\"reward\""));
                assert!(json.ends_with('}'));
            }
            other => panic!("unexpected {other:?}"),
        }
        no_event(
            &mut parser,
            &line("LogTaskbarReward: DispatchJson: {\"type\":\"character\",\"id\":4103}"),
        );
    }

    #[test]
    fn parses_slots_and_skills() {
        let mut parser = LogParser::new(0.0);

        match event(
            &mut parser,
            &line(
                "LogUnLua: nil\t [Debug Log]: \tCharacter Name: BP_PhantomCharacter_C_2147462760 Init Success: 1 ServerInit Success: 1, Eid: 5",
            ),
        ) {
            LogEvent::EidInit { bp, eid, .. } => {
                assert_eq!(bp, "BP_PhantomCharacter_C_2147462760");
                assert_eq!(eid, 5);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: WBP_MainBar_C:SetName 1\tnil\tfalse\tBP_PlayerCharacter_C_2147479437"),
        ) {
            LogEvent::SlotSet { slot, bp, .. } => {
                assert_eq!(slot, "1");
                assert_eq!(bp.as_deref(), Some("BP_PlayerCharacter_C_2147479437"));
            }
            other => panic!("unexpected {other:?}"),
        }
        no_event(
            &mut parser,
            &line(
                "LogUnLua: WBP_MainBar_C:SetName 3\tnil\ttrue\tBP_Boss_Linen_Summon1_C_2147461111",
            ),
        );

        match event(
            &mut parser,
            &line("LogUnLua: WBP_MainBar_C:SetPhantomName NameKey UI_CHAR_NAME_2401"),
        ) {
            LogEvent::SlotName { key, .. } => assert_eq!(key, "UI_CHAR_NAME_2401"),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: WBP_MainBar_C:SetPhantomName ContentEN Zhiliu"),
        ) {
            LogEvent::SlotEn { code, .. } => assert_eq!(code, "Zhiliu"),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: WBP_MainBar_C:SetPhantomName GetText 止流"),
        ) {
            LogEvent::SlotText { text, .. } => assert_eq!(text, "止流"),
            other => panic!("unexpected {other:?}"),
        }

        let start_use = event(
            &mut parser,
            &line(
                "LogTemp: gmy@ACharacterBase::Start RealUseSkill,Eid:1,SkillI:1040101,LocalRole:3,InstanceId:0",
            ),
        );
        match &start_use {
            LogEvent::Skill {
                eid,
                skill_id,
                local_role,
                phase,
                action,
                ..
            } => {
                assert_eq!((*eid, *skill_id, *local_role), (1, 1040101, 3));
                assert_eq!(phase.as_deref(), Some("start"));
                assert_eq!(action.as_deref(), Some("use"));
            }
            other => panic!("unexpected {other:?}"),
        }

        // P17：只认 Start RealUseSkill；Finish / RealStopSkill 不再计数
        no_event(
            &mut parser,
            &line(
                "LogTemp: gmy@ACharacterBase::Finish RealUseSkill,Eid:1,SkillI:1040101,LocalRole:3,InstanceId=0",
            ),
        );
        no_event(
            &mut parser,
            &line(
                "LogTemp: gmy@ACharacterBase::Finish RealStopSkill,Eid:1,SkillI:1040101,LocalRole:3,InstanceId:0",
            ),
        );
        no_event(
            &mut parser,
            &line(
                "LogCharacterBase: gmy@ACharacterBase::Start RealStopSkill,Eid:1,SkillI:1040101,CurSkillId=1040101,LocalRole:3,InstanceId:0,Reason=0",
            ),
        );

        match event(
            &mut parser,
            &line(
                "LogUnLua: gmy@WBP_Player_SkillPanel_PC_C WBP_Player_SkillPanel_PC_C:RefreshRoleSkillButton\t13\t410301",
            ),
        ) {
            LogEvent::PanelSkill { skill_id, .. } => assert_eq!(skill_id, 410301),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_match_flow_events() {
        let mut parser = LogParser::new(0.0);

        match event(
            &mut parser,
            &line("LogTemp: Warning: wzj-  预加载副本战斗资源，UnitId：410399   加载数量： 89"),
        ) {
            LogEvent::Preload { unit_id, count, .. } => {
                assert_eq!(unit_id, 410399);
                assert_eq!(count, 89);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            "LogInit: Command Line:  -EnableShippingLog -LogTimes -LogFiles",
        ) {
            LogEvent::Cmd { line, .. } => {
                assert_eq!(line, "-EnableShippingLog -LogTimes -LogFiles")
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            "LogTemp: Warning: bEnableShippingLog True, bForceEnableShippingLog False, bEffectiveEnableShippingLog True",
        ) {
            LogEvent::Diag {
                enable,
                force,
                effective,
                ..
            } => {
                assert!(enable);
                assert!(!force);
                assert!(effective);
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogWC: Display: LevelId : Chapter01_Kuangkeng_Part_01, LevelPackage : /Game/Maps/Levels/Chapter01/Chapter01_KuangKeng_Main/Art_Data/Chapter01_Kuangkeng_Part_01_Art/Chapter01_Kuangkeng_Part_01_Art",
            ),
        ) {
            LogEvent::Level {
                level_id, package, ..
            } => {
                assert_eq!(level_id, "Chapter01_Kuangkeng_Part_01");
                assert!(package.starts_with("/Game/Maps/"));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogSnowMoon: ChangeDungeonByDungeonId, MapLevelName is /Game/Maps/Prologue_AsycCombat",
            ),
        ) {
            LogEvent::Map { name, .. } => assert_eq!(name, "Prologue_AsycCombat"),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogGameMode: EnterDungeon callback, Ret is 0, DungeonId is 40604"),
        ) {
            LogEvent::DunEnter { dungeon_id, .. } => assert_eq!(dungeon_id, 40604),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogUnLua: nil\t [Debug Log]: \tSystemGuide EnterDungeonEvent DungeonId:\t40604"),
        ) {
            LogEvent::EnterGuide { dungeon_id, .. } => assert_eq!(dungeon_id, 40604),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line(
                "LogGameMode: AEMGameMode::InitDungeonComponent 初始化成功！GameModeType: AsyncCombat",
            ),
        ) {
            LogEvent::DunInit { mode, .. } => assert_eq!(mode, "AsyncCombat"),
            other => panic!("unexpected {other:?}"),
        }

        match event(
            &mut parser,
            &line("LogTemp: SoloRaidComponent:Init FloorId 1120 Level 180"),
        ) {
            LogEvent::SoloFloor {
                floor_id, level, ..
            } => {
                assert_eq!((floor_id, level), (1120, 180));
            }
            other => panic!("unexpected {other:?}"),
        }

        match event(&mut parser, &line("LogTemp: SoloRaidComponent:Init! 21704")) {
            LogEvent::SoloInit { dungeon_id, .. } => assert_eq!(dungeon_id, 21704),
            other => panic!("unexpected {other:?}"),
        }

        match event(&mut parser, &line("LogUnLua: Vote::: BattleNum = 7")) {
            LogEvent::Vote { battle_num, .. } => assert_eq!(battle_num, 7),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn parses_all_rift_events() {
        let mut parser = LogParser::new(0.0);

        assert!(matches!(
            event(
                &mut parser,
                &line("LogRift: RiftComponent:InitRiftBaseInfo 玩法开启")
            ),
            LogEvent::RiftInit { .. }
        ));
        match event(
            &mut parser,
            &line("LogRift: RiftComponent:StartRiftMainTimer 开始 TotalTime 180"),
        ) {
            LogEvent::RiftTimer { total_time, .. } => assert_eq!(total_time, 180),
            other => panic!("unexpected {other:?}"),
        }
        match event(
            &mut parser,
            &line("LogRift: RiftComponent:EnterRoom 进入房间 RoomId 3"),
        ) {
            LogEvent::RiftEnterRoom { room_id, .. } => assert_eq!(room_id, 3),
            other => panic!("unexpected {other:?}"),
        }
        match event(
            &mut parser,
            &line("LogRift: RiftComponent:ActiveRoomMonsterSpawn RoomId 3 SpawnId 9"),
        ) {
            LogEvent::RiftSpawn {
                room_id, spawn_id, ..
            } => assert_eq!((room_id, spawn_id), (3, 9)),
            other => panic!("unexpected {other:?}"),
        }
        match event(
            &mut parser,
            &line("LogRift: RiftComponent:OnRiftRoomReached 房间达标 RoomId 3"),
        ) {
            LogEvent::RiftClear { room_id, .. } => assert_eq!(room_id, 3),
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(
            event(
                &mut parser,
                &line("LogRift: RiftComponent:OnRiftTotalReached")
            ),
            LogEvent::RiftTotal { .. }
        ));
        match event(
            &mut parser,
            &line("LogRift: RiftComponent:RandomRiftBossUnitId 随机 Boss UnitId 8515605"),
        ) {
            LogEvent::RiftBossPick { unit_id, .. } => assert_eq!(unit_id, 8515605),
            other => panic!("unexpected {other:?}"),
        }
        match event(
            &mut parser,
            &line(
                "LogRift: RiftComponent:OnStaticCreatorEvent 最终 Boss 静态点已激活 Eid 93 UnitId 8515605",
            ),
        ) {
            LogEvent::RiftBossActive { eid, unit_id, .. } => {
                assert_eq!((eid, unit_id), (93, 8515605));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(matches!(
            event(
                &mut parser,
                &line("LogRift: RiftComponent:OnRiftFinalBossDead")
            ),
            LogEvent::RiftBossDead { .. }
        ));
    }

    #[test]
    fn dropped_lines_produce_no_events() {
        let mut parser = LogParser::new(0.0);
        no_event(
            &mut parser,
            &line("LogTemp: Display: Something completely unrelated"),
        );
        no_event(
            &mut parser,
            &line("LogStaticMesh: [Me_DungeonSettlement_01] Mesh is marked for CPU read."),
        );
        no_event(
            &mut parser,
            &line(
                "LogTemp: gmy@ACharacterBase::Finish RealUseSkill,Eid:1,SkillI:1040101,LocalRole:3,InstanceId=0",
            ),
        );
        no_event(
            &mut parser,
            &line("LogTaskbarReward: Trying to connect pipe: \\\\.\\pipe\\TBH_RewardPipe"),
        );
    }

    #[test]
    fn serde_uses_camel_case_tag_and_fields() {
        let payload = LogEvent::DunEnter {
            t: 1.5,
            dungeon_id: 40604,
        };
        let value = serde_json::to_value(&payload).unwrap();
        assert_eq!(value["k"], "dunEnter");
        assert_eq!(value["dungeonId"], 40604);
        assert_eq!(value["t"], 1.5);

        let skill = LogEvent::Skill {
            t: 2.0,
            eid: 1,
            skill_id: 1040101,
            local_role: 3,
            phase: Some("start"),
            action: Some("use"),
        };
        let value = serde_json::to_value(&skill).unwrap();
        assert_eq!(value["k"], "skill");
        assert_eq!(value["skillId"], 1040101);
        assert_eq!(value["localRole"], 3);
        assert_eq!(value["phase"], "start");
        assert_eq!(value["action"], "use");

        let settle = LogEvent::Settle {
            t: 3.0,
            win: true,
            player_time: Some(71.25),
            game_time: Some(71.5),
            dungeon_id: 40604,
        };
        let value = serde_json::to_value(&settle).unwrap();
        assert_eq!(value["k"], "settle");
        assert_eq!(value["playerTime"], 71.25);
        assert_eq!(value["gameTime"], 71.5);
        assert_eq!(value["dungeonId"], 40604);

        let ai = LogEvent::AiCreate {
            t: 4.0,
            unit_id: 8513605,
            eid: 2,
        };
        let value = serde_json::to_value(&ai).unwrap();
        assert_eq!(value["k"], "aiCreate");
        assert_eq!(value["unitId"], 8513605);
        assert_eq!(value["eid"], 2);
    }

    /// 测试便捷：推入字节、取出完整行并压缩缓冲。
    fn drain(buffer: &mut LineBuffer, bytes: &[u8]) -> (usize, Vec<String>) {
        let mut ranges = Vec::new();
        let (completed, consumed) = buffer.push(bytes, &mut ranges);
        let lines = ranges
            .iter()
            .map(|range| buffer.text(range.clone()).into_owned())
            .collect();
        buffer.compact(consumed);
        (completed, lines)
    }

    #[test]
    fn line_buffer_handles_bom_crlf_and_partial_lines() {
        let mut buffer = LineBuffer::new();

        let (completed, lines) = drain(&mut buffer, b"\xEF\xBB\xBFfirst\nsecond");
        assert_eq!(completed, 1);
        assert_eq!(lines, vec!["first".to_string()]);

        let (completed, lines) = drain(&mut buffer, b"\r\nthird\r\n");
        assert_eq!(completed, 2);
        assert_eq!(lines, vec!["second".to_string(), "third".to_string()]);

        let (completed, lines) = drain(&mut buffer, b"incomplete");
        assert_eq!(completed, 0);
        assert!(lines.is_empty());
    }

    #[test]
    fn line_buffer_discards_overlong_lines() {
        let mut buffer = LineBuffer::new();
        let mut huge = vec![b'a'; MAX_LINE_BYTES + 16];
        huge.push(b'\n');
        let (completed, lines) = drain(&mut buffer, &huge);
        assert_eq!(completed, 1);
        assert!(lines.is_empty());

        let (completed, lines) = drain(&mut buffer, b"ok\n");
        assert_eq!(completed, 1);
        assert_eq!(lines, vec!["ok".to_string()]);
    }

    #[test]
    fn line_buffer_keeps_bom_rules_after_overlong_first_line() {
        let mut buffer = LineBuffer::new();
        let mut input = vec![b'a'; MAX_LINE_BYTES + 1];
        input.extend_from_slice(b"\n\xEF\xBB\xBFok\n");
        let (completed, lines) = drain(&mut buffer, &input);
        assert_eq!(completed, 2);
        assert_eq!(lines, vec!["\u{feff}ok".to_string()]);
    }

    #[test]
    fn line_buffer_handles_empty_first_line_and_split_bom() {
        let mut buffer = LineBuffer::new();
        let (completed, lines) = drain(&mut buffer, b"\xEF\xBB\xBF\r\n");
        assert_eq!(completed, 1);
        assert_eq!(lines, vec![String::new()]);

        let (_, lines) = drain(&mut buffer, b"\xEF\xBB\xBFx\n");
        assert_eq!(lines, vec!["\u{feff}x".to_string()]);

        let mut split = LineBuffer::new();
        let (completed, lines) = drain(&mut split, b"\xEF\xBB");
        assert_eq!(completed, 0);
        assert!(lines.is_empty());
        let (completed, lines) = drain(&mut split, b"\xBFok\n");
        assert_eq!(completed, 1);
        assert_eq!(lines, vec!["ok".to_string()]);
    }

    #[test]
    fn line_buffer_handles_cross_chunk_crlf_and_invalid_utf8() {
        let mut buffer = LineBuffer::new();
        let (completed, lines) = drain(&mut buffer, b"a\r");
        assert_eq!(completed, 0);
        assert!(lines.is_empty());
        let (completed, lines) = drain(&mut buffer, b"\nb\r\r\nc\r\nd");
        assert_eq!(completed, 3);
        assert_eq!(
            lines,
            vec!["a".to_string(), "b\r".to_string(), "c".to_string()]
        );
        let (completed, lines) = drain(&mut buffer, b"e\n");
        assert_eq!(completed, 1);
        assert_eq!(lines, vec!["de".to_string()]);

        let mut invalid = LineBuffer::new();
        let (completed, lines) = drain(&mut invalid, b"\xEF\xBB\xBFbad\xFF\n");
        assert_eq!(completed, 1);
        assert_eq!(lines, vec!["bad\u{FFFD}".to_string()]);
    }

    #[test]
    fn replay_fallback_precedes_log_timestamps() {
        let started_at = 1_795_267_380.0;
        assert_eq!(fallback_timestamp(true, started_at), 0.0);
        assert_eq!(fallback_timestamp(false, started_at), started_at);
    }
}
