'use strict';
// Fork extensions; server/index.js calls register() once with its private helpers.
module.exports.register = (deps) => {
  require('./history').register(deps);
  require('./configs').register(deps);
  require('./player-diagnostics').register(deps);
  require('./hls-ocr').register(deps);
  require('./drm').register(deps);
  const fongmi = require('./fongmi');
  fongmi.register(deps);
  fongmi.start(deps);
};
