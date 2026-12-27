using '../main.bicep'

// The IDs are variables on the 'production' GitHub environment, never committed: this repo is
// public. The build fails if one isn't set.
param environment = 'production'
// By digest, because a tag can be moved to another image.
var image = readEnvironmentVariable('CONTAINER_IMAGE')
param containerImage = contains(image, '@sha256:') ? image : fail('CONTAINER_IMAGE must be pinned by digest')
param signInClientId = readEnvironmentVariable('SIGN_IN_CLIENT_ID')
param ownerObjectId = readEnvironmentVariable('OWNER_OBJECT_ID')
param ownerTenantId = readEnvironmentVariable('OWNER_TENANT_ID')
param ownerEmail = readEnvironmentVariable('OWNER_EMAIL')
