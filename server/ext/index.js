'use strict';
// Fork extensions; server/index.js calls register() once with its private helpers.
module.exports.register = (deps) => {
  require('./configs').register(deps);
  require('./fongmi').start(deps);
};
