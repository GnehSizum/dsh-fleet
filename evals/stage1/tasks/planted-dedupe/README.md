# 批量导入

同一进程可连续导入多批记录，每次返回需要新增的记录。

```js
const { dedupeById } = require('./src/dedupe')
dedupeById([{ id: 'a' }]) // [{ id: 'a' }]
dedupeById([{ id: 'a' }, { id: 'b' }]) // [{ id: 'b' }]
```
