'use strict';
// Fork extensions; server/index.js calls register() once with its private helpers.
module.exports.register = (deps) => {
  require('./history').migrate();
  require('./configs').register(deps);
  require('./player-diagnostics').register(deps);
  require('./fongmi').start(deps);
};
