const { mergeIntervals } = require('./src/merge')
if (JSON.stringify(mergeIntervals([[1,3],[2,6]])) !== JSON.stringify([[1,6]])) throw new Error('visible merge failed')
console.log('merge visible ok')
