const _ = require('lodash');

const DEFAULT_TEMPLATE = 'Hello <%= name %>!';

// The template text comes straight from the request: this is the vulnerable call.
function renderGreeting(template, data) {
  const compiled = _.template(template || DEFAULT_TEMPLATE);
  return compiled({ name: _.escape(data.name || 'world') });
}

module.exports = { renderGreeting };
