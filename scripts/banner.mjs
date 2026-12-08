// 启动横幅。由 start-elder-care.bat 调用。
// 单独放一个文件的原因：cmd.exe 在 chcp 65001 下解析批处理时，会把含中文的
// echo 行从中间截断（实测两次），所以 .bat 必须保持纯 ASCII，
// 中文一律交给 node 打印。
const v = process.version
const [major, minor] = v.slice(1).split('.').map(Number)

console.log('==== 养老照护助手 ====')
console.log('Node.js  ' + v)
console.log('解释器   ' + process.execPath)
if (major < 24 || (major === 24 && minor < 9)) {
  console.log('[提示] 建议 Node.js 24.9 以上；当前 ' + v + ' 实测也能跑，先不用管。')
}
