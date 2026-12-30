/**
 * ashare-volpulse 单文件 JS 插件协议权威类型定义（Plugin Contract v1）
 *
 * 本文件是插件 ABI、独立行情 DTO、生命周期上下文与输出契约的唯一权威源。
 * docs/PLUGIN_GUIDE.md 与 docs/specs/plugin-system.md 均以本文件为准。
 */

// ============================================================================
// 1. 基础枚举与只读行情 DTO（与主程序内部结构解耦，保障 ABI 长期稳定）
// ============================================================================

export type PluginRuntimeMode = 'LIVE' | 'REPLAY';

export type PluginMarketPhase =
  | 'PRE_MARKET'
  | 'OPEN_AUCTION'
  | 'AUCTION_GAP'
  | 'MORNING_SESSION'
  | 'LUNCH_BREAK'
  | 'AFTERNOON_SESSION'
  | 'POST_MARKET'
  | 'CLOSED_DAY';

export type PluginVolumeState = 'EXPANDING' | 'FLAT' | 'SHRINKING' | 'UNAVAILABLE';

export type PluginVolumePriceQuadrant =
  | 'EXPANDING_UP'
  | 'EXPANDING_DOWN'
  | 'SHRINKING_UP'
  | 'SHRINKING_DOWN';

export type PluginScopeTarget = 'market_total' | 'indices' | 'watchlist';

export type PluginAlertSubscription = 'none' | 'self' | 'all';

/**
 * 视觉语义色板（遵循 A 股暗色红涨绿跌规范）：
 * - up: 红（正偏离 / 偏强 / 看多 / 低吸偏多信号）
 * - down: 绿（负偏离 / 偏弱 / 看空 / 高抛回落信号）
 * - warn: 琥珀（警示 / 阈值临近 / 风险提示）
 * - accent: 蓝（中性信息高亮）
 * - neutral: 灰（常规状态）
 */
export type PluginSemanticTone = 'up' | 'down' | 'warn' | 'accent' | 'neutral';

export type PluginSignalTone = 'up' | 'down' | 'neutral';

export type PluginLineStyle = 'solid' | 'dashed' | 'dotted';

export type PluginMarkerShape = 'triangleUp' | 'triangleDown' | 'circle' | 'diamond';

/**
 * 标准化单分钟分时点 DTO（所有数值单位均已标准化，缺失保持 null，绝不补零）
 */
export interface PluginBarPoint {
  /** 折叠午休后的连续交易分钟索引 0..239（0=09:30, 119=11:29, 120=13:00, 239=14:59） */
  readonly minuteIndex: number;
  /** 可读分钟标签（HH:mm，如 "09:30".."14:59"） */
  readonly minuteLabel: string;
  /** 该分钟收盘价 / 点位（人民币元 / 指数点） */
  readonly price: number;
  /** 当日截至该分钟的累计成交量（单位：股） */
  readonly cumVolumeShares: number;
  /** 当日截至该分钟的累计成交额（单位：人民币元） */
  readonly cumTurnoverCny: number;
  /** 该单分钟净增量成交额（单位：人民币元；跨缺口或首分钟缺失竞价锚点时为 null） */
  readonly barTurnoverCny: number | null;
}

/**
 * 沪深两市聚合分时点 DTO
 */
export interface PluginMarketTotalBarPoint {
  readonly minuteIndex: number;
  /** 两市累计成交额（单位：人民币元） */
  readonly cumTurnoverCny: number;
  /** 两市单分钟净增量成交额（单位：人民币元；无法确定时为 null） */
  readonly barTurnoverCny: number | null;
}

/**
 * 标准化实时报价快照 DTO
 */
export interface PluginQuoteView {
  /** 最新价 / 点位（元 / 点） */
  readonly price: number;
  /** 昨收价 / 昨收点位（元 / 点） */
  readonly prevClose: number;
  /** 今开价 / 今开点位（元 / 点） */
  readonly open: number;
  /** 截至当前时刻的日内最高价（回放模式下严格仅含截至当前帧的已观测最高价） */
  readonly high: number;
  /** 截至当前时刻的日内最低价（回放模式下严格仅含截至当前帧的已观测最低价） */
  readonly low: number;
  /** 涨跌额（元 / 点） */
  readonly changeAmt: number;
  /** 涨跌幅百分比数值（如 +1.46% 为 1.46，-2.35% 为 -2.35） */
  readonly changePct: number;
  /** 当日累计成交量（单位：股） */
  readonly volumeShares: number;
  /** 当日累计成交额（单位：人民币元） */
  readonly turnoverCny: number;
  /** 行情交易日 YYYY-MM-DD */
  readonly tradeDate: string;
  /** 行情时间戳（Unix 毫秒） */
  readonly timestampMs: number;
}

/**
 * 标准化能量计算指标 DTO
 */
export interface PluginEnergyMetricsView {
  readonly minuteIndex: number;
  /** 当前分钟已过秒数：0..59，闭合时刻（11:30:00 / 15:00:00 / 回放）为 60 */
  readonly elapsedSeconds: number;
  /** 今日截至当前累计成交额（元） */
  readonly todayCumTurnoverCny: number | null;
  /** 对比基线同期对齐累计成交额（元） */
  readonly baselineAlignedCumTurnoverCny: number | null;
  /** 累计成交额同比差额（元） */
  readonly cumDiffCny: number | null;
  /** 累计成交额同比变化率小数（如 +12.5% 为 0.125） */
  readonly cumRatio: number | null;
  /** 累计成交额同比变化率百分比（如 +12.5% 为 12.5） */
  readonly cumRatioPct: number | null;
  /** 全天预测成交额（元） */
  readonly predictedFullDayTurnoverCny: number | null;
  readonly volumeState: PluginVolumeState;
  /** 滚动边际量比趋势斜率（百分点/分钟） */
  readonly slope: number | null;
  /** 滚动区间增量倍数（如 1.5 表示 1.5x） */
  readonly windowMultiple: number | null;
  /** 滚动区间边际偏离百分比 (windowMultiple - 1) * 100 */
  readonly windowDeviationPct: number | null;
  /** 当前斜率滚动窗口长度（分钟，3 / 5 / 10） */
  readonly slopeWindow: number;
}

/**
 * 独立稳定的单标的（受管指数 / 自选股）行情 DTO
 * - 回放模式下 todaySeries 严格截断至 minuteIndex <= 当前帧 minuteIndex，绝不包含未来数据
 * - 传给插件前由宿主深冻结或独立克隆，避免插件间相互污染
 */
export interface PluginSymbolView {
  /** 标准大写 thscode，如 "600519.SH"、"300750.SZ"、"510300.SH" */
  readonly symbol: string;
  readonly name: string;
  readonly isIndex: boolean;
  readonly quote: Readonly<PluginQuoteView> | null;
  readonly metrics: Readonly<PluginEnergyMetricsView> | null;
  /** 今日 09:25 集合竞价成交额（元） */
  readonly auctionTurnoverCny: number | null;
  /** 上一交易日 09:25 集合竞价成交额（元） */
  readonly prevAuctionTurnoverCny: number | null;
  /** 上一交易日全天成交额（元） */
  readonly prevFullDayTurnoverCny: number | null;
  /** 今日截至当前帧的连续交易分钟序列（回放模式严格防前视截断） */
  readonly todaySeries: readonly Readonly<PluginBarPoint>[];
  /** 上一交易日完整分钟序列 */
  readonly prevSeries: readonly Readonly<PluginBarPoint>[];
  /** 当前标的本身是否存在数据降级或缺失 */
  readonly degraded: boolean;
}

/**
 * 沪深两市总成交额聚合 DTO（000001.SH + 399106.SZ，不含北证）
 */
export interface PluginMarketTotalView {
  readonly symbol: 'MARKET_TOTAL';
  readonly name: string;
  readonly tradeDate: string | null;
  readonly prevTradeDate: string | null;
  /** 沪深两市实时累计成交额（元） */
  readonly cumTurnoverCny: number | null;
  /** 沪市全市场成交额（元） */
  readonly shTurnoverCny: number | null;
  /** 深市全市场成交额（元） */
  readonly szTurnoverCny: number | null;
  readonly auctionTurnoverCny: number | null;
  readonly prevAuctionTurnoverCny: number | null;
  readonly prevFullDayTurnoverCny: number | null;
  readonly metrics: Readonly<PluginEnergyMetricsView> | null;
  /** 今日截至当前帧的两市分钟聚合序列（回放模式严格防前视截断） */
  readonly todaySeries: readonly Readonly<PluginMarketTotalBarPoint>[];
  readonly prevSeries: readonly Readonly<PluginMarketTotalBarPoint>[];
  readonly degraded: boolean;
}

/**
 * 轻量行情摘要 DTO（供 onSchedule 定时任务使用，避免传输 240 根全量序列）
 */
export interface PluginMarketSummary {
  readonly phase: PluginMarketPhase;
  readonly tradeDate: string | null;
  readonly stale: boolean;
  readonly marketTotalCumTurnoverCny: number | null;
  readonly symbols: readonly Readonly<{
    symbol: string;
    name: string;
    isIndex: boolean;
    price: number | null;
    changePct: number | null;
    turnoverCny: number | null;
  }>[];
}

// ============================================================================
// 2. 声明式配置 Schema 与清洗后配置结构
// ============================================================================

export type PluginConfigField =
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'number';
      readonly default: number | null;
      readonly min?: number;
      readonly max?: number;
      readonly step?: number;
      readonly nullable?: boolean;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'boolean';
      readonly default: boolean;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'string';
      readonly default: string;
      readonly placeholder?: string;
      readonly maxLength?: number;
    }
  | {
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'select';
      readonly default: string;
      readonly options: readonly Readonly<{ value: string; label: string }>[];
    }
  | {
      /**
       * 敏感字段（如 Webhook URL、API Token）：
       * - 经 Electron safeStorage 独立加密落盘，不入 SQLite 明文、不向 UI 回显
       * - 仅通过 ctx.secrets 暴露给实盘 onInit / onConfigChange / onSchedule / onAlert
       * - 严禁出现在 evaluate(ctx) 或 REPLAY 模式中
       */
      readonly key: string;
      readonly label: string;
      readonly description?: string;
      readonly type: 'secret';
      readonly default?: '';
      readonly placeholder?: string;
    };

export interface PluginConfigSchema {
  /** 插件级全局参数（最多 20 项） */
  readonly global?: readonly PluginConfigField[];
  /** 按单只自选股或受管指数独立覆写的参数（最多 20 项） */
  readonly perSymbol?: readonly PluginConfigField[];
}

/** 清洗并合并默认值后的非敏感配置（绝不包含 type: 'secret' 字段） */
export interface PluginConfigValues {
  readonly global: Readonly<Record<string, number | boolean | string | null>>;
  readonly perSymbol: Readonly<
    Record<string, Readonly<Record<string, number | boolean | string | null>>>
  >;
}

/** 仅向实盘异步/生命周期钩子提供的已解密敏感字段映射（未配置时值为 null） */
export type PluginSecretsMap = Readonly<Record<string, string | null>>;

// ============================================================================
// 3. 宿主工具集与日志
// ============================================================================

export interface PluginLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PluginHelpers {
  /**
   * 计算长度固定 241 的分时均价线（VWAP = cumTurnoverCny / cumVolumeShares）：
   * - 槽位 0（09:25）固定为 null；槽位 1..240 对应 minuteIndex 0..239
   * - 回放模式下严格基于截断后的 todaySeries 计算，未来槽位恒为 null
   * - 成交量 <= 0 或缺失槽位恒返回 null，绝不补零
   */
  calcVwapSeries(symbolView: PluginSymbolView): Array<number | null>;
  /**
   * 对长度 241 的数值序列计算滚动简单均值（跳过槽位 0 集合竞价；窗口内存在 null 时返回 null）
   */
  calcMa(values: ReadonlyArray<number | null>, window: number): Array<number | null>;
  /**
   * 将 minuteIndex 映射为 HH:mm：
   * - -1 → "09:25"（集合竞价）
   * - 0..239 → "09:30".."14:59"（严格对齐 src/core/tradingClock.ts）
   * - 越界值安全返回 ""（不抛出 RangeError）
   */
  minuteIndexToLabel(minuteIndex: number): string;
  /**
   * 将图表槽位 slotIndex ∈ [0, 240] 映射为时间标签（0 → "09:25"，1 → "09:30"，240 → "15:00"；越界返回 ""）
   */
  slotIndexToLabel(slotIndex: number): string;
  /** 按量级格式化人民币成交额（如 "1.28万亿"、"864.5亿"、"3.4亿"、"5,820万"） */
  formatTurnover(cny: number | null): string;
  /** 计算单标的当前量价四象限（大盘、降级、平量或平盘时返回 null） */
  calcVolumePriceQuadrant(symbolView: PluginSymbolView): PluginVolumePriceQuadrant | null;
}

// ============================================================================
// 4. 全部生命周期与业务钩子上下文定义
// ============================================================================

/** 所有钩子共享的基础上下文 */
export interface PluginBaseContext {
  readonly pluginId: string;
  readonly mode: PluginRuntimeMode;
  readonly isReplay: boolean;
  /** 非敏感配置（已按 configSchema 清洗并填充默认值） */
  readonly config: PluginConfigValues;
  /** 当日工作状态（按 pluginId + mode + tradeDate 隔离，切交易日或新回放自动清空） */
  readonly state: Record<string, unknown>;
  /** 插件实例持久内存状态（按 pluginId + mode 隔离，跨交易日保留，适合缓存本地持仓表等） */
  readonly store: Record<string, unknown>;
  /** 宿主分配的插件私有磁盘目录（userData/plugin-data/<pluginId>/） */
  readonly dataDir: string;
  readonly helpers: PluginHelpers;
  /** 结构化日志（转发到设置页前自动脱敏已配置的 secret 明文） */
  readonly log: PluginLogger;
}

/** 传给 onInit / onConfigChange / onDispose 的上下文 */
export interface PluginLifecycleContext extends PluginBaseContext {
  /** 实盘模式下包含该插件已解密的 secret 字段；REPLAY 模式下恒为空对象 {} */
  readonly secrets: PluginSecretsMap;
  readonly tradeDate: string | null;
}

/** 传给 onDayStart 的上下文（实盘首次见到有效交易日或跨日时、回放单日开始前触发） */
export interface PluginDayStartContext extends PluginBaseContext {
  readonly tradeDate: string;
  readonly prevTradeDate: string | null;
  readonly secrets: PluginSecretsMap;
}

/** 传给实盘定时钩子 onSchedule 的上下文（仅 LIVE，REPLAY 永不调用） */
export interface PluginScheduleContext extends PluginBaseContext {
  readonly mode: 'LIVE';
  readonly isReplay: false;
  readonly timestampMs: number;
  readonly secrets: PluginSecretsMap;
  readonly marketSummary: Readonly<PluginMarketSummary>;
}

/**
 * 传给每帧同步评估钩子 evaluate 的上下文（实盘与回放共用）
 * - 为降低密钥意外暴露面，evaluate 不提供 secrets 字段
 */
export interface PluginEvaluateContext extends PluginBaseContext {
  readonly phase: PluginMarketPhase;
  /** 是否处于连续竞价阶段（MORNING_SESSION | AFTERNOON_SESSION） */
  readonly isContinuousTrading: boolean;
  readonly stale: boolean;
  readonly tradeDate: string | null;
  readonly prevTradeDate: string | null;
  /** 连续交易分钟索引 0..239；09:25 集合竞价时为 null */
  readonly minuteIndex: number | null;
  /** 图表时间槽位 0..240（0=09:25 竞价锚点，1..240=minuteIndex+1） */
  readonly slotIndex: number;
  /** 当前分钟已过秒数：0..59，闭合时刻（11:30:00 / 15:00:00 / 回放）为 60 */
  readonly elapsedSeconds: number;
  readonly timestampMs: number;
  readonly marketTotal: Readonly<PluginMarketTotalView>;
  readonly indices: readonly Readonly<PluginSymbolView>[];
  readonly watchlist: readonly Readonly<PluginSymbolView>[];
}

/** 传给实盘告警回调 onAlert 的上下文（仅 LIVE，REPLAY 永不调用） */
export interface PluginAlertContext extends PluginBaseContext {
  readonly mode: 'LIVE';
  readonly isReplay: false;
  readonly secrets: PluginSecretsMap;
}

/** 实盘告警回调事件 DTO（传给 onAlert 的第一参数） */
export interface PluginAlertCallbackEvent {
  readonly id: number;
  /** 事件类型：VOLUME_SLOPE / 各类阈值规则 / PLUGIN_SIGNAL */
  readonly eventType:
    | 'VOLUME_SLOPE'
    | 'MARKET_MILESTONE'
    | 'MARKET_PREDICT_ABOVE'
    | 'MARKET_PREDICT_BELOW'
    | 'PRICE_ABOVE'
    | 'PRICE_BELOW'
    | 'CHANGE_PCT_ABOVE'
    | 'CHANGE_PCT_BELOW'
    | 'PLUGIN_SIGNAL';
  readonly symbol: string;
  readonly name: string;
  readonly tradeDate: string;
  /** 0..239 为连续交易分钟；-1 表示 09:25 集合竞价阶段触发的插件信号 */
  readonly minuteIndex: number;
  readonly direction: 'SURGE' | 'SHRINK' | null;
  readonly slope: number | null;
  readonly windowMultiple: number | null;
  readonly cumRatio: number | null;
  readonly ruleKey: string | null;
  readonly thresholdMeta: Readonly<{
    ruleType: string;
    thresholdValue: number;
    actualValue: number;
    unit: 'CNY' | 'PRICE' | 'PCT';
    tone: 'up' | 'down';
  }> | null;
  readonly pluginMeta: Readonly<{
    pluginId: string;
    pluginName: string;
    tag: string;
    tone: PluginSignalTone;
    chartMarker?: Readonly<PluginChartMarker> | null;
  }> | null;
  readonly message: string;
  readonly createdAt: number;
  readonly isSimulated: boolean;
}

// ============================================================================
// 5. evaluate(ctx) 结构化输出契约
// ============================================================================

export interface PluginChartMarker {
  /** 标注短文字（≤ 6 字符，如 "T买"、"T卖"） */
  readonly label: string;
  readonly shape?: PluginMarkerShape;
  /** 合法颜色值（#RGB / #RRGGBB / rgba(...)） */
  readonly color?: string;
  /**
   * 可选指定价格纵坐标；缺省自动锚定该槽位分时价（MARKET_TOTAL 锚定上证点位右轴）。
   * 注意：09:25 集合竞价槽位（slotIndex = 0）的连续分时价恒为 null，若要在 09:25 竞价信号上绘图请显式传入 price（如开盘价）。
   */
  readonly price?: number;
}

export interface PluginSignalOutput {
  /** 归属标的（必须是 'MARKET_TOTAL' 或当前监控的指数/自选股） */
  readonly symbol: string;
  /**
   * 信号规则键（≤ 80 字符）；宿主自动拼接为全局唯一键 PLUGIN:<pluginId>:<symbol>:<signalKey>
   * 进行冷却或当日单次去重
   */
  readonly signalKey: string;
  readonly tone?: PluginSignalTone;
  /** 事件流短徽章文案（≤ 12 字符） */
  readonly tag?: string;
  /** 完整提示文案（≤ 240 字符） */
  readonly message: string;
  /** 冷却分钟数（默认 5，范围 0..240；oncePerDay=true 时忽略） */
  readonly cooldownMinutes?: number;
  /** 是否每个交易日最多触发一次（默认 false；为 true 时盘中重启自动水合） */
  readonly oncePerDay?: boolean;
  /** 可选：自动把本次触发点持久标注在主图价格曲线上（重启与回放拖动均保留） */
  readonly chartMarker?: PluginChartMarker;
}

export interface PluginOverlayLine {
  readonly id: string;
  /** 图例与 Tooltip 显示名称（≤ 16 字符；ECharts 内部命名空间为 plugin:<pluginId>:<id>） */
  readonly name: string;
  /** 'price' 叠加到上图右轴（MARKET_TOTAL 对应上证点位）；'marginal' 叠加到下图右轴 */
  readonly axis: 'price' | 'marginal';
  readonly color: string;
  /** 线宽 0.5..4，默认 1.2 */
  readonly width?: number;
  readonly style?: PluginLineStyle;
  /** 长度固定 241 的序列（槽位 0=09:25，1..240=09:30..15:00），缺失保持 null 绝不补零 */
  readonly data: ReadonlyArray<number | null>;
  /**
   * 历史值是否会随后续帧发生重绘（默认 false）：
   * - false（如 VWAP、移动均线）：回放模式按终态曲线 + 逐帧截断游标压缩存储，极省内存
   * - true（如全天动态回归线）：回放模式按帧差分存储
   */
  readonly repaintable?: boolean;
}

export interface PluginPriceLine {
  readonly id: string;
  /** 参考线标签（≤ 20 字符） */
  readonly label: string;
  readonly value: number;
  readonly axis?: 'price' | 'marginal';
  readonly color?: string;
  readonly style?: PluginLineStyle;
}

export interface PluginOverlayMarker {
  readonly id?: string;
  /** 图表槽位 0..240（与 minuteIndex 二选一；若同时提供优先 slotIndex） */
  readonly slotIndex?: number;
  /** 连续交易分钟索引 0..239 */
  readonly minuteIndex?: number;
  readonly axis?: 'price' | 'marginal';
  /** 缺省自动锚定对应槽位分时价或边际量比 */
  readonly value?: number;
  /** 标注短文字（≤ 8 字符） */
  readonly label: string;
  /** Tooltip 详情（≤ 160 字符，宿主自动 HTML 转义） */
  readonly detail?: string;
  readonly shape?: PluginMarkerShape;
  readonly color?: string;
}

export interface PluginSymbolOverlay {
  /** 每插件单标的最多 6 条（跨插件单图总线数硬上限 12 条） */
  readonly lines?: readonly PluginOverlayLine[];
  /** 每插件单标的最多 10 条 */
  readonly priceLines?: readonly PluginPriceLine[];
  /** 每插件单标的最多 40 个 */
  readonly markers?: readonly PluginOverlayMarker[];
}

export interface PluginBadgeOutput {
  /** 短标签文案（≤ 10 字符） */
  readonly text: string;
  readonly tone: PluginSemanticTone;
  /** 悬停提示（≤ 120 字符） */
  readonly tooltip?: string;
}

export interface PluginEvaluateResult {
  readonly signals?: readonly PluginSignalOutput[];
  readonly overlays?: Readonly<Record<string, PluginSymbolOverlay>>;
  /** 每插件单标的最多 2 个（跨插件单标的 HUD 总上限 3 个） */
  readonly badges?: Readonly<Record<string, readonly PluginBadgeOutput[]>>;
}

// ============================================================================
// 6. 插件默认导出契约（VolpulsePluginV1）
// ============================================================================

/**
 * 插件 ID 校验规则：
 * - 正则：^(?!.*\.\.)[a-z0-9](?:[a-z0-9._-]{1,62}[a-z0-9])$
 * - 长度 3..64，仅含小写字母、数字、点号、下划线与连字符
 * - 禁止连续点号 ".."、禁止以点号/符号开头或结尾
 * - 禁止 Windows 设备保留名（con, prn, aux, nul, com1..com9, lpt1..lpt9，含首点前缀）
 */
export interface VolpulsePluginV1 {
  readonly apiVersion: 1;
  readonly id: string;
  /** 显示名称（≤ 32 字符） */
  readonly name: string;
  /** 语义化版本（≤ 24 字符） */
  readonly version: string;
  /** 简要说明（≤ 240 字符） */
  readonly description: string;
  /** 作者标识（≤ 48 字符） */
  readonly author?: string;
  readonly scope?: readonly PluginScopeTarget[];
  /** 是否允许参与复盘回放（默认 true；纯实盘外发类插件请设为 false） */
  readonly supportsReplay?: boolean;
  /**
   * 实盘告警事件订阅模式（仅 LIVE，REPLAY 永不触发 onAlert）：
   * - 'none'（默认）：不接收 onAlert
   * - 'self'：仅接收本插件自身发出的 PLUGIN_SIGNAL
   * - 'all'：接收全系统实盘告警（急放/急缩 + 阈值提醒 + 所有插件信号）
   */
  readonly subscribeAlerts?: PluginAlertSubscription;
  /**
   * 是否允许在 09:25 集合竞价阶段（OPEN_AUCTION / AUCTION_GAP 且存在有效竞价锚点时）派发本插件信号
   * 默认 false（仅连续竞价派发）；竞价信号的 minuteIndex 统一记为 -1
   */
  readonly allowAuctionSignals?: boolean;
  /** 实盘定时任务周期（秒，最小 5，仅配合 onSchedule 使用） */
  readonly scheduleIntervalSec?: number;
  readonly configSchema?: PluginConfigSchema;

  onInit?(ctx: PluginLifecycleContext): void | Promise<void>;
  onDayStart?(ctx: PluginDayStartContext): void | Promise<void>;
  onConfigChange?(ctx: PluginLifecycleContext): void | Promise<void>;
  onSchedule?(ctx: PluginScheduleContext): void | Promise<void>;
  /** 同步评估钩子（实盘与回放共用；禁止返回 Promise，严禁在内部执行阻塞 IO） */
  evaluate?(ctx: PluginEvaluateContext): PluginEvaluateResult | void;
  /** 实盘告警异步回调（仅 LIVE，单插件并发上限 3、队列 20、超时 10s） */
  onAlert?(event: PluginAlertCallbackEvent, ctx: PluginAlertContext): void | Promise<void>;
  onDispose?(ctx: PluginLifecycleContext): void | Promise<void>;
}

/** 类型辅助函数（单 JS 插件无需引入依赖，可配合 JSDoc `@type {import('./volpulse-plugin').VolpulsePluginV1}` 使用） */
export type VolpulsePluginModule =
  | VolpulsePluginV1
  | { readonly default: VolpulsePluginV1 };
