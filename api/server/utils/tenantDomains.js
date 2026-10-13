let cachedMap;

function getTenantDomainMap() {
  if (cachedMap === undefined) {
    try {
      cachedMap = JSON.parse(process.env.TENANT_DOMAIN_MAP || '{}');
    } catch {
      cachedMap = {};
    }
  }
  return cachedMap;
}

/** @param {string} email @returns {string | undefined} */
function deriveTenantFromEmail(email) {
  const domain = (email || '').split('@')[1]?.toLowerCase();
  if (!domain) {
    return undefined;
  }
  return getTenantDomainMap()[domain];
}

/** Clear the cached domain map - useful for tests */
function clearTenantDomainCache() {
  cachedMap = undefined;
}

module.exports = { deriveTenantFromEmail, clearTenantDomainCache };
