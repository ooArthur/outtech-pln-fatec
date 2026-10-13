const handleText = require('./handleText');
const sendEmail = require('./sendEmail');
const queue = require('./queue');
const files = require('./files');
const tenantDomains = require('./tenantDomains');
const tenantScope = require('./tenantScope');

module.exports = {
  ...handleText,
  sendEmail,
  ...files,
  ...queue,
  ...tenantDomains,
  ...tenantScope,
};
