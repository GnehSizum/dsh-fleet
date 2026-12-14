# 按幂等键创建记录

每个创建请求携带一个幂等键。可以在同一进程中查看已创建的记录。

```js
const { createRecord, listRecords } = require('./src/idempotency')
createRecord('a', 'Ada') // { id: 1, key: 'a', name: 'Ada' }
listRecords() // [{ id: 1, key: 'a', name: 'Ada' }]
```
