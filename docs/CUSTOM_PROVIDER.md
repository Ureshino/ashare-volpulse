# 自定义 HTTP 数据源接入指南（v1）

通过本协议，你可以用任意语言（Python / Go / Node.js / Rust / C# 等）编写一个轻量 HTTP 服务，将自有行情通道、量化终端或自建数据库接入 `ashare-volpulse`。

- **按能力接入**：只需实现必填的 `/v1/health` 与你关心的端点（其余能力自动沿用内置公开源）。
- **异常自动兜底**：自定义源超时、断连或限流时，客户端会自动平滑切回内置公开源，恢复后自动切回。
- **默认关闭**：开源版未启用时不会发出任何请求。

---

## 1. 快速接入（3 步）

1. **启动 HTTP 服务**：建议绑定 `127.0.0.1`（如 `http://127.0.0.1:18080`），按本文契约实现 `/v1/health` 与所需业务端点。
2. **填写并测试**：打开应用「**设置 → 数据与系统 → 自定义 HTTP 数据源**」，填入服务地址（如有鉴权同时保存认证令牌），点击 **「连接测试」** 校验协议版本与能力列表。
3. **保存生效**：勾选需接管的能力并点击 **「保存配置」**，无需重启即可热生效。

---

## 2. 通用约定

### 2.1 请求与鉴权

- **方法与编码**：全部端点均为 `HTTP GET`，响应必须返回 `Content-Type: application/json; charset=utf-8`。
- **请求头**：
  - `Accept: application/json`
  - `X-Volpulse-Protocol: 1`
  - `Authorization: Bearer <token>`（仅在客户端配置了认证令牌时携带；**严禁通过 URL Query 传参**）
- **Base URL 规则**：仅支持 `http://` 与 `https://`，不允许携带用户名密码、Query 或 Hash；客户端自动去除尾部 `/`。
- **超时**：默认 `5000ms`（客户端可配 `1000–30000ms`）。

### 2.2 统一字段与单位规范

| 字段 | 规范 | 示例与注意事项 |
| --- | --- | --- |
| 标的代码 `symbol` | 大写标准 `thscode`（仅沪深） | `000001.SH`、`399106.SZ`、`600519.SH`、`510300.SH`（匹配 `^\d{6}\.(SH\|SZ)$`） |
| 交易日 `tradeDate` / `date` | `YYYY-MM-DD`（北京时间） | `"2026-12-22"` |
| 时间戳 `timestampMs` | Unix 毫秒正整数 | `1797903000000` |
| 价格 / 点位 | 元 / 指数点（有限非负数 `>= 0`） | 停牌或竞价前无成交允许 `0` |
| 成交额 `turnover` / `cumTurnover` / `barTurnover` / `auctionTurnover` | **人民币元**（有限非负数） | **绝非万元或亿元**；缺失请省略或传 `null`，**严禁补 `0`** |
| 成交量 `volumeShares` / `cumVolume` | **股**（有限非负数） | 上游为「手」时需 `× 100` |
| 涨跌幅 `changePct` | 百分比数值 | `+1.46%` 传 `1.46`，`-2.35%` 传 `-2.35`（非 `0.0146`） |

### 2.3 两条关键口径要求

1. **两市总成交额聚合**：客户端固定按 **`000001.SH`（上证指数）+ `399106.SZ`（深证综指）** 计算沪深两市总成交额。若启用 `snapshots` 或 `intraday`，请确保这两只指数均可稳定返回（推荐同时启用两项，保证今昨同源）。
2. **创业板指 `399006.SZ` 口径组 (`cybScopeGroup`)**：公开源在 `399006.SZ` 上存在细微口径差异，自定义源默认归入独立组 `"custom"`（避免跨源混算制造假放缩量）。若确认上游口径与内置组完全一致，可在 `/v1/health` 中声明 `"tx_sina"` 或 `"em_hithink"`。

---

## 3. API 端点契约

| 端点 | 必需性 | 对应能力 | 用途 |
| --- | :---: | --- | --- |
| `GET /v1/health` | **必填** | — | 健康检查、协议校验与能力发现 |
| `GET /v1/snapshots` | 可选 | `snapshots` | 批量实时行情快照（盘中 3–15s 轮询） |
| `GET /v1/intraday` | 可选 | `intraday` | 单标的多日 1 分钟分时基线与 `09:25` 竞价锚点 |
| `GET /v1/calendar` | 可选 | `calendar` | A 股交易所交易日历（每日最多拉取 1 次） |
| `GET /v1/search` | 可选 | `search` | 沪深 A 股、指数与场内 ETF/LOF 搜索 |

---

### 3.1 `GET /v1/health`（必填）

用于设置页连接测试、能力发现及故障恢复探测。

```json
{
  "ok": true,
  "protocolVersion": "1",
  "name": "My Local Bridge",
  "capabilities": {
    "snapshots": true,
    "intraday": true,
    "calendar": true,
    "search": false
  },
  "cybScopeGroup": "custom",
  "serverTimeMs": 1797903000123
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `ok` | `boolean` | 是 | 为 `true` 视为健康；为 `false` 时可附带 `message`（最多截断 160 字符）说明原因 |
| `protocolVersion` | `string` | 是 | 固定为 `"1"` |
| `capabilities` | `object` | 是 | `snapshots` / `intraday` / `calendar` / `search`，至少 1 项为 `true`（缺省视为 `false`） |
| `name` | `string` | 否 | 服务端自报简称（最多保留 24 字符） |
| `cybScopeGroup` | `"custom" \| "tx_sina" \| "em_hithink"` | 否 | `399006.SZ` 口径组，缺省 `"custom"` |
| `serverTimeMs` | `number` | 否 | 服务端当前 Unix 毫秒时间戳 |
| `message` | `string` | 否 | 可选状态或错误说明 |

---

### 3.2 `GET /v1/snapshots`

**Query 参数**：`symbols`（必填）— 逗号分隔的标准 `thscode` 列表，单次最多 50 个（超出时客户端自动分批）。  
示例：`GET /v1/snapshots?symbols=000001.SH,399106.SZ,399006.SZ,600519.SH`

```json
{
  "items": [
    {
      "symbol": "000001.SH",
      "name": "上证指数",
      "price": 3548.37,
      "prevClose": 3538.95,
      "open": 3567.84,
      "high": 3585.22,
      "low": 3539.01,
      "changeAmt": 9.42,
      "changePct": 0.27,
      "volumeShares": 49352629600,
      "turnover": 771861010309,
      "tradeDate": "2026-12-22",
      "timestampMs": 1797922803000
    }
  ]
}
```

| 字段 | 类型 | 必填 | 校验与缺省规则 |
| --- | --- | :---: | --- |
| `symbol` | `string` | 是 | 须匹配 `^\d{6}\.(SH\|SZ)$` 且在本次请求列表中（否则跳过） |
| `price` / `prevClose` | `number` | 是 | 有限非负数 |
| `turnover` | `number` | 是 | **当日累计成交额（元）**，有限非负数 |
| `tradeDate` | `string` | 是 | 合法 `YYYY-MM-DD` 日期 |
| `timestampMs` | `number` | 是 | 有限正整数 |
| `name` | `string` | 否 | 缺省时由客户端自动从内置指数名/自选股名称补全 |
| `open` / `high` / `low` | `number` | 否 | 缺省回退为 `price`；若提供须为有限非负数 |
| `changeAmt` / `changePct` | `number` | 否 | 缺省且 `price > 0 && prevClose > 0` 时自动按差值与百分比补算 |
| `volumeShares` | `number` | 否 | 累计成交量（**股**），缺省为 `0`；若提供须为有限非负数 |

> **部分缺失约定**：个别标的暂无数据时直接不返回该条目即可；若整批有效条目数为 `0`，客户端判定本次拉取失败并触发退避与备源切换。

---

### 3.3 `GET /v1/intraday`

**Query 参数**：
- `symbol`（必填）：单个标准 `thscode`，如 `000001.SH`
- `days`（选填）：期望返回的最近交易日数量，默认 `5`（客户端会限制在 `1..30`，通常请求 `5` 或 `10`）

```json
{
  "symbol": "000001.SH",
  "days": [
    {
      "tradeDate": "2026-12-22",
      "prevClose": 3538.95,
      "auction": {
        "openPrice": 3567.84,
        "auctionTurnover": 12728771688.5
      },
      "bars": [
        {
          "minuteIndex": 0,
          "minuteStr": "09:30",
          "price": 3565.12,
          "cumVolume": 1823400000,
          "cumTurnover": 29541200000,
          "barTurnover": 16812428311.5
        },
        {
          "minuteIndex": 1,
          "minuteStr": "09:31",
          "price": 3562.45,
          "cumVolume": 2911000000,
          "cumTurnover": 46210900000,
          "barTurnover": 16669700000
        }
      ]
    }
  ]
}
```

#### 字段约束

| 层级 | 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | :---: | --- |
| `days[]` | `tradeDate` | `string` | 是 | 合法 `YYYY-MM-DD`，可升序或倒序，客户端自动去重排序 |
| `days[]` | `prevClose` | `number \| null` | 否 | 昨收价（`> 0`） |
| `days[]` | `auction` | `{ openPrice, auctionTurnover } \| null` | 否 | `09:25` 集合竞价锚点；无数据时传 `null`。`openPrice > 0`、`auctionTurnover >= 0` |
| `bars[]` | `minuteIndex` | `integer` | 是 | 连续交易折叠索引 **`0..239`** |
| `bars[]` | `price` | `number` | 是 | 该分钟价格/点位（有限非负数） |
| `bars[]` | `cumTurnover` | `number` | 是 | **截至该分钟的当日累计成交额（元）**，须包含开盘集合竞价 |
| `bars[]` | `minuteStr` | `string` | 否 | 如 `"09:30"`，缺省按 `minuteIndex` 自动生成 |
| `bars[]` | `cumVolume` | `number` | 否 | 截至该分钟的当日累计成交量（股），缺省 `0` |
| `bars[]` | `barTurnover` | `number \| null` | 否 | 该分钟纯增量成交额（元）；缺省时客户端按前一根或 `auction` 自动差分计算 |

#### 分钟轴与集合竞价必读规则

- **240 根连续折叠轴**：上午 `0..119` 对应 `09:30–11:29`，下午 `120..239` 对应 `13:00–14:59`（含 `14:57–15:00` 收盘集合竞价终态）。
- **必须剔除**：`11:30–13:00` 午休节点，以及 `15:01–15:30` 盘后固定价格交易数据。
- **首分钟与竞价关系**：`bars[0].cumTurnover` 须包含 `09:25` 集合竞价成交额；若 `auction.auctionTurnover > bars[0].cumTurnover`，客户端会判定竞价口径异常并自动丢弃 `auction`。
- **前推 / 后推时间戳对齐**：若上游 1 分钟 K 线采用后推命名（`09:31` 表示 `09:30–09:31`），请在桥接层映射为 `minuteIndex = 0`（`09:30`），最后一分钟映射为 `minuteIndex = 239`。

---

### 3.4 `GET /v1/calendar`

**Query 参数**：`start`（选填，默认近 400 天前）、`end`（选填，默认 30 天后），均为 `YYYY-MM-DD`。

支持以下**任一**响应格式（需至少包含 1 个有效开市日，否则客户端视为失败并回退）：

```json
{
  "items": [
    { "date": "2026-12-21", "isOpen": true },
    { "date": "2026-12-22", "isOpen": true },
    { "date": "2026-12-26", "isOpen": false }
  ]
}
```

或简写格式（仅列出开市日）：

```json
{
  "openDates": ["2026-12-21", "2026-12-22"]
}
```

---

### 3.5 `GET /v1/search`

**Query 参数**：`q`（必填，UTF-8 URL 编码关键词）、`limit`（选填，默认 `10`，上限 `50`）。

```json
{
  "items": [
    {
      "symbol": "600519.SH",
      "ticker": "600519",
      "name": "贵州茅台",
      "exchange": "SH",
      "assetType": "STOCK"
    },
    {
      "symbol": "510300.SH",
      "ticker": "510300",
      "name": "沪深300ETF",
      "exchange": "SH",
      "assetType": "FUND"
    }
  ]
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | :---: | --- |
| `symbol` | `string` | 是 | 标准沪深 `thscode`（北交所与场外基金将被过滤） |
| `name` | `string` | 是 | 非空标的名称 |
| `ticker` | `string` | 否 | 6 位代码；若提供须与 `symbol` 前 6 位一致 |
| `exchange` | `"SH" \| "SZ"` | 否 | 交易所；若提供须与 `symbol` 后缀一致 |
| `assetType` | `"STOCK" \| "INDEX" \| "FUND"` | 否 | 缺省时由客户端按沪深代码规则推断 |

---

## 4. 错误响应与 HTTP 状态码

非 `200` 响应建议返回标准错误体（纯文本也会按状态码处理）：

```json
{
  "error": {
    "code": "RATE_LIMITED",
    "message": "Upstream quota exceeded, retry after 5s"
  }
}
```

| HTTP 状态码 | 客户端行为 |
| --- | --- |
| `200` | 执行契约校验；JSON 损坏或必选结构缺失时记为可重试故障 |
| `400` / `404` | 请求非法或未实现端点；不重试，回退内置源 |
| `401` / `403` | 令牌无效或无权限；不重试，提示检查认证令牌并回退内置源 |
| `429` | 限流；触发指数退避并平滑故障转移 |
| `5xx` / 网络超时 | 上游暂不可用；计入失败次数后切至内置源，冷却后自动探测恢复 |

---

## 5. 最小可运行参考骨架（Python 零依赖）

保存为 `bridge.py` 后执行 `python bridge.py`，即可在 `http://127.0.0.1:18080` 通过应用「连接测试」，随后将 `TODO` 替换为你的行情数据查询即可：

```python
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST, PORT = "127.0.0.1", 18080
AUTH_TOKEN = ""  # 可选：非空时校验 Authorization: Bearer <AUTH_TOKEN>


class BridgeHandler(BaseHTTPRequestHandler):
    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if AUTH_TOKEN and self.headers.get("Authorization") != f"Bearer {AUTH_TOKEN}":
            return self._json(401, {"error": {"code": "UNAUTHORIZED", "message": "Invalid token"}})

        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)

        if parsed.path == "/v1/health":
            return self._json(200, {
                "ok": True,
                "protocolVersion": "1",
                "name": "Local Bridge",
                "capabilities": {"snapshots": True, "intraday": True, "calendar": True, "search": False},
                "cybScopeGroup": "custom",
            })

        if parsed.path == "/v1/snapshots":
            symbols = [s.strip().upper() for s in query.get("symbols", [""])[0].split(",") if s.strip()]
            # TODO: 返回实时快照列表（成交额单位：人民币元，成交量：股）
            return self._json(200, {"items": []})

        if parsed.path == "/v1/intraday":
            symbol = query.get("symbol", [""])[0].strip().upper()
            days = int(query.get("days", ["5"])[0])
            # TODO: 返回近 days 日 1 分钟分时（minuteIndex 0..239，折叠午休，过滤 >15:00）
            return self._json(200, {"symbol": symbol, "days": []})

        if parsed.path == "/v1/calendar":
            # TODO: 返回覆盖 start..end 的开市日期列表
            return self._json(200, {"openDates": []})

        return self._json(404, {"error": {"code": "NOT_FOUND", "message": f"Unknown path: {parsed.path}"}})


if __name__ == "__main__":
    print(f"Bridge listening on http://{HOST}:{PORT}")
    ThreadingHTTPServer((HOST, PORT), BridgeHandler).serve_forever()
```

---

## 6. 联调自检

```bash
# 1. 健康检查与能力声明
curl -s http://127.0.0.1:18080/v1/health

# 2. 两市关键指数与个股快照（核对 turnover 是否为人民币元、volumeShares 是否为股）
curl -s "http://127.0.0.1:18080/v1/snapshots?symbols=000001.SH,399106.SZ,399006.SZ,600519.SH"

# 3. 1 分钟分时基线（核对完整交易日恰有 0..239 共 240 根，且 bars[0].cumTurnover >= auction.auctionTurnover）
curl -s "http://127.0.0.1:18080/v1/intraday?symbol=000001.SH&days=2"

# 4. 交易日历（核对能正确排除周末与法定节假日）
curl -s "http://127.0.0.1:18080/v1/calendar?start=2026-01-01&end=2026-12-31"
```

上线前最后确认：
- [ ] `000001.SH` 与 `399106.SZ` 均能稳定返回，相加等于沪深两市总成交额。
- [ ] `bars[239].cumTurnover` 与当日收盘快照 `turnover` 基本一致，且不含 `11:30–13:00` 午休与 `15:01–15:30` 盘后定价数据。
- [ ] 鉴权 Token 仅走 `Authorization: Bearer <token>` 请求头，不暴露在 URL 中。

---

> 应用侧 UI 交互、调度优先级、安全卫生与验收细节属于内部设计规格，见 [`docs/specs/custom-http-provider.md`](specs/custom-http-provider.md)。
