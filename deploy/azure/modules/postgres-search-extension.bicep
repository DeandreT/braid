param serverName string
param currentExtensions string

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' existing = {
  name: serverName
}

// The database-roles job installs pg_trgm before migrations can run.
var requiredExtension = 'pg_trgm'
var normalizedExtensions = map(split(currentExtensions, ','), extension => toLower(trim(extension)))
resource extensionAllowlist 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = if (!contains(normalizedExtensions, requiredExtension)) {
  parent: server
  name: 'azure.extensions'
  properties: {
    source: 'user-override'
    value: empty(trim(currentExtensions)) ? requiredExtension : '${currentExtensions},${requiredExtension}'
  }
}
