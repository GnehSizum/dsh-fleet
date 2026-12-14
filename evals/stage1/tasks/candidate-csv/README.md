# CSV 导入

每次读取一行 CSV，按列返回字符串数组。

```js
const { parseCsvLine } = require('./src/csv')
parseCsvLine('007,Ada,active') // ['007', 'Ada', 'active']
```
