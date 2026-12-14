# 今日记录

按 Asia/Shanghai 的自然日判断记录时间 `timestamp` 是否属于 `now` 所在的今天。两个参数均为带时区的 ISO 时间字符串。

```js
const { isToday } = require('./src/timezone')
isToday('2026-06-01T08:00:00Z', '2026-06-01T04:00:00Z') // true
```
