const request = 'dsh:pick-directory'
const response = 'dsh:directory-result'
let sequence = 0

exports.pick = function pick(signal) {
  return new Promise((resolve, reject) => {
    const id = ++sequence
    function finish(error, path) {
      process.off('message', receive)
      process.off('disconnect', disconnect)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve(path)
    }
    function receive(message) {
      if (message?.type === response && message.id === id) finish(null, message.path)
    }
    function abort() { finish(new Error('native directory picker aborted')) }
    function disconnect() { finish(new Error('directory picker disconnected')) }
    if (signal.aborted) return abort()
    if (!process.connected) return disconnect()
    signal.addEventListener('abort', abort)
    process.on('message', receive)
    process.once('disconnect', disconnect)
    try {
      process.send({ type: request, id }, error => { if (error) finish(error) })
    } catch (error) {
      finish(error)
    }
  })
}

exports.serve = function serve(child, open, log) {
  let busy = false
  child.on('message', async message => {
    if (message?.type !== request || !Number.isSafeInteger(message.id)) return
    let path = null
    if (!busy) {
      busy = true
      try {
        path = await open()
      } catch (error) {
        log('选择工作区失败：' + error)
      } finally {
        busy = false
      }
    }
    if (child.connected) {
      child.send({ type: response, id: message.id, path }, error => {
        if (error) log('返回工作区路径失败：' + error)
      })
    }
  })
}
