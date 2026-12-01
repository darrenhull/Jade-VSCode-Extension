'use strict';

const {stableVersion,alphaVersion}=require('./ReleaseVersion.cjs');

function releaseNotesForVersion(changelog,version) {
  if(!stableVersion.test(version)&&!alphaVersion.test(version))throw Error('A stable or alpha release version is required.');
  const lines=changelog.replace(/\r\n/g,'\n').split('\n'),notes=[];let selected=false;
  for(const line of lines) {
    const heading=/^# (?:v)?(\d+\.\d+\.\d+(?:-alpha\.[1-9]\d*)?)(?:\s|$)/.exec(line);
    if(heading){if(selected)break;selected=heading[1]===version;continue;}
    if(selected)notes.push(line);
  }
  return notes.join('\n').trim();
}
module.exports={releaseNotesForVersion};
