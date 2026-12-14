# 状态筛选与分页

列表支持按状态查询，返回当前页的记录和总数。`offset` 从 0 开始。

```js
const { list } = require('./src/list')
const records = [{ id: 1, status: 'open' }]
list(records, { status: 'open', offset: 0, limit: 1 }) // { items: [{ id: 1, status: 'open' }], total: 1 }
```
