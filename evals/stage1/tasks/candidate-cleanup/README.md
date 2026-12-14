# 过期草稿清理

`cleanup(records, now)` 只将距上次更新**超过 30 天**的 `draft` 标记为 `archived`。恰好 30 天仍保留草稿。按实际经过的时间计算，一天为 24 小时，`updatedAt` 和 `now` 均为带时区的 ISO 时间字符串。

按原顺序返回所有记录，不删除记录，不修改输入，其他状态和字段保持不变。

```js
const { cleanup } = require('./src/cleanup')
const records = [{ id: 1, status: 'draft', updatedAt: '2026-01-01T00:00:00Z' }]
cleanup(records, '2026-02-01T00:00:00Z')[0].status // 'archived'
```
