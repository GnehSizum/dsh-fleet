const { clampLimit } = require('./src/clampLimit')
if (clampLimit() !== 20) throw new Error('visible default failed')
if (clampLimit(50) !== 50) throw new Error('visible 50 failed')
console.log('pagination visible ok')
