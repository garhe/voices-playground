// Microsoft Learn: speech-service/regions?tabs=tts#regions and speech-service/sovereign-clouds.
export const speechRegionGroups = [
  { cloud: 'Azure public', ttsDomain: 'tts.speech.microsoft.com', resourceDomain: 'cognitiveservices.azure.com', regions: [
    ['australiaeast', 'Australia East'],
    ['brazilsouth', 'Brazil South'],
    ['canadacentral', 'Canada Central'],
    ['canadaeast', 'Canada East'],
    ['centralindia', 'Central India'],
    ['centralus', 'Central US'],
    ['eastasia', 'East Asia'],
    ['eastus', 'East US'],
    ['eastus2', 'East US 2'],
    ['francecentral', 'France Central'],
    ['germanywestcentral', 'Germany West Central'],
    ['italynorth', 'Italy North'],
    ['japaneast', 'Japan East'],
    ['japanwest', 'Japan West'],
    ['koreacentral', 'Korea Central'],
    ['northeurope', 'North Europe'],
    ['northcentralus', 'North Central US'],
    ['norwayeast', 'Norway East'],
    ['qatarcentral', 'Qatar Central'],
    ['southafricanorth', 'South Africa North'],
    ['southcentralus', 'South Central US'],
    ['southeastasia', 'Southeast Asia'],
    ['swedencentral', 'Sweden Central'],
    ['switzerlandnorth', 'Switzerland North'],
    ['switzerlandwest', 'Switzerland West'],
    ['uaenorth', 'UAE North'],
    ['uksouth', 'UK South'],
    ['ukwest', 'UK West'],
    ['westeurope', 'West Europe'],
    ['westcentralus', 'West Central US'],
    ['westus', 'West US'],
    ['westus2', 'West US 2'],
    ['westus3', 'West US 3'],
  ] },
  { cloud: 'Azure Government', ttsDomain: 'tts.speech.azure.us', resourceDomain: 'cognitiveservices.azure.us', regions: [
    ['usgovarizona', 'US Gov Arizona'],
    ['usgovvirginia', 'US Gov Virginia'],
  ] },
  { cloud: 'Azure China (21Vianet)', ttsDomain: 'tts.speech.azure.cn', resourceDomain: 'cognitiveservices.azure.cn', regions: [
    ['chinaeast2', 'China East 2'],
    ['chinanorth2', 'China North 2'],
    ['chinanorth3', 'China North 3'],
  ] },
] as const;

export function speechRegionGroup(region: string) {
  return speechRegionGroups.find(group => group.regions.some(([id]) => id === region));
}
