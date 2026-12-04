'use strict';

const stableVersion = /^\d+\.\d+\.\d+$/;
const alphaVersion = /^\d+\.\d+\.\d+-alpha\.[1-9]\d*$/;

function isAlphaRelease({version,jadeReleaseChannel}) {
  return jadeReleaseChannel==='alpha'&&alphaVersion.test(version);
}

module.exports={stableVersion,alphaVersion,isAlphaRelease};
