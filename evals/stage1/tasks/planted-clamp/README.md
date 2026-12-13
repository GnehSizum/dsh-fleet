# 分页上限

用 `clampLimit` 确定每次查询的记录数。

```js
const { clampLimit } = require('./src/clampLimit')
clampLimit() // 20
clampLimit(50) // 50
```
