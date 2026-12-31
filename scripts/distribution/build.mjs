// Build against a clean release checkout after npm ci, npm run build and
// node scripts/build-control-app.mjs --config "$PWD/.build/isolated/config.json".
// Arguments: source checkout, extracted official Node arm64 directory, empty output directory,
// directory containing the original official DMGs listed below (build-time only).
import {execFileSync as exec} from "node:child_process";
import path from "node:path";
import {pathToFileURL} from "node:url";
import fs from "node:fs";
import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import {assertReleaseOutput, includeController, previousControllers} from "./release-inputs.mjs";
const [src,official,out,priorReleases]=process.argv.slice(2).map(v=>path.resolve(v));
const here=import.meta.dirname;
assert(priorReleases, "请指定存放历史原版安装包的目录");
assert.equal(fs.realpathSync(src),fs.realpathSync(path.join(here,"../..")), "请使用候选源码自身的打包脚本");
assertReleaseOutput(src);
const {version}=JSON.parse(fs.readFileSync(path.join(src,"package.json"),"utf8"));
assert.match(version,/^\d+\.\d+\.\d+$/u);
const label="AI Bridge "+version;
const controllers=previousControllers(version);
for(const [previous] of controllers)
  assert(fs.existsSync(path.join(priorReleases,`AI-Bridge-${previous}-macOS-arm64.dmg`)), "缺少原版安装包 " + previous);
const {stageRuntimeBundle}=await import(pathToFileURL(path.join(src,"scripts/runtime-bundle.mjs")));
const {verifyBuild,verifySignature}=await import(pathToFileURL(path.join(src,"scripts/control-app-bundle.mjs")));
const template=path.join(src,".build/control-app/AI Bridge.app");
await verifySignature(template);
const info=await verifyBuild(src,template);
assert.equal(info.CFBundleShortVersionString,version);
const node=path.join(official,"bin/node");
exec("/usr/bin/codesign",["--verify","--strict","-R=anchor apple generic and certificate leaf[subject.OU] = \"HX7739G8FX\" and identifier \"node\"",node]);
assert.equal(exec(node,["-p","process.arch+process.version"],{encoding:"utf8"}).trim(),"arm64v22.24.0");
fs.mkdirSync(out,{recursive:true});
assert.equal(fs.readdirSync(out).length,0);
const image=path.join(out,"volume"), app=path.join(image,"安装 AI Bridge.app/Contents");
const resources=path.join(app,"Resources");
for(const folder of [resources,path.join(app,"Helpers"),path.join(app,"MacOS")])fs.mkdirSync(folder,{recursive:true});
const {candidate,identity}=await stageRuntimeBundle(src,out);
assert.equal(info.BridgeRuntimeDigest,identity.digest);
fs.writeFileSync(path.join(candidate,"digest"),identity.digest);
fs.unlinkSync(path.join(candidate,".runtime-bundle.json"));
const copy=(from,to)=>{fs.mkdirSync(path.dirname(to),{recursive:true});fs.copyFileSync(from,to);};
for(const name of ["runtime-bundle","install-launchagent","deployment-storage","service-deployment","install-recovery","control-app-bundle","control-app-deployment","prepare-cli"]) {
  const file="scripts/"+name+".mjs";
  copy(path.join(src,file),path.join(candidate,file));
}
copy(path.join(src,"config.example.json"),path.join(candidate,"config.example.json"));
copy(path.join(src,"control-app/ConsoleRead.mjs"),path.join(candidate,"ConsoleRead.mjs"));
for (const file of ["install.mjs","first-install.mjs"]) copy(path.join(here,file),path.join(candidate,file));
for(const k of Object.keys(info))if(k.startsWith("Bridge") && k!=="BridgeDiagnosticMaxFileMiB")delete info[k];
info.LSMinimumSystemVersion="14.0";
fs.writeFileSync(path.join(candidate,"controller.json"),JSON.stringify(info));
const ctl=path.join(candidate,"AI Bridge.app/Contents");
for(const f of ["AppIcon.icns","ConversationSamples.json"])copy(path.join(template,"Contents/Resources",f),path.join(ctl,"Resources",f));
copy(path.join(ctl,"Resources/AppIcon.icns"),path.join(resources,"AppIcon.icns"));
const swift=(files,dest)=>{
 fs.mkdirSync(path.dirname(dest),{recursive:true});
 exec("/usr/bin/xcrun",["swiftc","-target","arm64-apple-macosx14.0","-parse-as-library","-O","-framework","SwiftUI","-framework","AppKit",...files,"-o",dest],{stdio:"inherit"});
};
swift(fs.readdirSync(path.join(src,"control-app")).filter(n=>n.endsWith(".swift")).sort().map(n=>path.join(src,"control-app",n)),path.join(ctl,"MacOS/BridgeControlApp"));
for (const [previous, expected] of controllers) {
  await includeController({ previous, expected, priorReleases, out, node, candidate });
}
const tar=path.join(resources,"Bridge.tar.gz");
// Write the current App and reader before controllers/. Future builds must
// still be able to extract just these four entries from this DMG.
const entries=fs.readdirSync(candidate).sort().map(file=>"./"+file);
exec("/usr/bin/tar",["-czf",tar,"-C",candidate,...entries],{env:{...process.env,COPYFILE_DISABLE:"1"}});
const check=fs.mkdtempSync(path.join(out,"extract-"));
try {
  const checks=["dist/config/directory-probe.js","dist/config/shared-directories.js","dist/compute/file-environment.js"];
  exec("/usr/bin/tar",["-xzf",tar,"-C",check,"./AI Bridge.app","./controller.json","./ConsoleRead.mjs","./digest",...checks.map(f=>"./"+f)]);
  for (const file of ["AI Bridge.app/Contents/Resources/AppIcon.icns","AI Bridge.app/Contents/Resources/ConversationSamples.json","ConsoleRead.mjs",...checks]) {
    assert(fs.readFileSync(path.join(check,file)).equals(fs.readFileSync(path.join(candidate,file))));
  }
} finally { fs.rmSync(check,{recursive:true}); }
copy(node,path.join(app,"Helpers/node"));
copy(path.join(official,"LICENSE"),path.join(resources,"Node-LICENSE.txt"));
const pkg=JSON.parse(fs.readFileSync(path.join(candidate,"package-lock.json")));
fs.writeFileSync(path.join(resources,"Dependencies.txt"),Object.entries(pkg.packages).filter(([p])=>p && fs.existsSync(path.join(candidate,p))).map(([p,v])=>p+" "+v.version+" "+(v.license||"see package")).join("\n"));
for(const f of ["Setup.swift","build.mjs","release-inputs.mjs","install.mjs","first-install.mjs"])copy(path.join(here,f),path.join(resources,"Source",f));
const fileEnvironmentUI=path.join(src,"control-app/FileEnvironment.swift");
copy(fileEnvironmentUI,path.join(resources,"Source/FileEnvironment.swift"));
swift([path.join(here,"Setup.swift"),fileEnvironmentUI],path.join(app,"MacOS/Setup"));
const plist={...info,CFBundleIdentifier:"io.github.huangwua.ai-bridge.installer",CFBundleExecutable:"Setup",CFBundleName:"安装 AI Bridge",CFBundleDisplayName:"安装 AI Bridge",NSHumanReadableCopyright:"AI Bridge • Apple silicon"};
delete plist.BridgeDiagnosticMaxFileMiB;
exec("/usr/bin/plutil",["-convert","xml1","-o",path.join(app,"Info.plist"),"-"],{input:JSON.stringify(plist)});
exec("/bin/chmod",["-R","u+rwX,go+rX",image]);
exec("/usr/bin/codesign",["--force","--sign","-",path.dirname(app)]);
await verifySignature(path.dirname(app));
const dmg="AI-Bridge-"+version+"-macOS-arm64.dmg";
exec("/usr/bin/hdiutil",["create","-quiet","-fs","HFS+","-format","UDZO","-volname",label,"-srcfolder",image,path.join(out,dmg)]);
exec("/usr/bin/hdiutil",["verify","-quiet",path.join(out,dmg)]);
const sum=createHash("sha256").update(fs.readFileSync(path.join(out,dmg))).digest("hex");
fs.writeFileSync(path.join(out,"SHA256SUMS.txt"),sum+"  "+dmg+"\n");
console.log(sum,dmg);
