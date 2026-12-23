// 普通业务脚本，无需引用 SDK。两个按钮分别演示原生 Fetch 和异步 XHR。
(() => {
  const output = document.querySelector('#result')
  const input = document.querySelector('#value')
  const show = data => { output.textContent = JSON.stringify(data, null, 2) }

  document.querySelector('#get').onclick = async () => {
    try {
      const response = await fetch('/api/echo?' + new URLSearchParams({value: input.value}))
      show(await response.json())
    } catch (err) {
      output.textContent = err.message
    }
  }

  document.querySelector('#post').onclick = () => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/echo?from=demo')
    xhr.responseType = 'json'
    xhr.setRequestHeader('Content-Type', 'application/json')
    xhr.onload = () => show(xhr.response)
    xhr.onerror = () => { output.textContent = '请求失败' }
    xhr.send(JSON.stringify({value: input.value}))
  }
})()
