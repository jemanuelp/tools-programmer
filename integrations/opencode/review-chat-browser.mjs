// Headless Chromium driver for the isolated review-chat runtime probe.
import assert from "node:assert/strict"

const [port, app, session, mode] = process.argv.slice(2)
const [page] = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
const socket = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => {
  socket.onopen = resolve
  socket.onerror = reject
})
let id = 0
const pending = new Map()
const loadedSessions = new Set()
socket.onmessage = ({ data }) => {
  const reply = JSON.parse(data)
  if (reply.method === "Network.responseReceived" && reply.params.response.status === 204) {
    const path = new URL(reply.params.response.url).pathname
    if (path.startsWith(`/api/session/${session}/form/`) && path.endsWith("/reply")) {
      console.log(`FORM_REPLY ${path}`)
    }
  }
  if (reply.method === "Network.responseReceived" && reply.params.response.status === 200) {
    loadedSessions.add(new URL(reply.params.response.url).pathname)
  }
  const done = pending.get(reply.id)
  if (done) {
    pending.delete(reply.id)
    if (reply.error) done.reject(new Error(reply.error.message))
    else done.resolve(reply.result)
  }
}
function call(method, params) {
  return new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, returnByValue: true })
  if (exceptionDetails) throw new Error(`Browser evaluation failed: ${exceptionDetails.text}`)
  return result.value
}
async function waitFor(expression) {
  for (let attempt = 0; attempt < 40; attempt++) {
    const result = await evaluate(expression).catch(() => false)
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`Browser condition timed out: ${expression}`)
}
async function click(options) {
  const [x, y] = await waitFor(`(() => {
    const { aria, label } = ${JSON.stringify(options)};
    const matches = [...document.querySelectorAll("button,[role=checkbox]")]
      .filter(el => el.getBoundingClientRect().width && !el.disabled &&
        (aria ? el.getAttribute("aria-label") === aria : el.innerText?.trim().startsWith(label)));
    const target = matches.at(-1);
    target?.scrollIntoView({ block: "center", inline: "nearest" });
    const bounds = target?.getBoundingClientRect();
    return bounds && [bounds.x + bounds.width / 2, bounds.y + bounds.height / 2];
  })()`)
  for (const type of ["mousePressed", "mouseReleased"]) {
    await call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 })
  }
  await new Promise(resolve => setTimeout(resolve, 400))
}

try {
  assert.ok(session && app)
  await call("Network.enable", {})
  await call("Page.navigate", { url: `${app}/?session=${session}` })
  const sessionLoaded = () => [...loadedSessions].some(path =>
    path === `/api/session/${session}` || path === `/api/session/${session}/message`)
  for (let i = 0; i < 40 && !sessionLoaded(); i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  assert.ok(sessionLoaded(), "Requested session did not load")
  // The request can complete before the client finishes restoring its composer.
  await new Promise(resolve => setTimeout(resolve, 3000))
  await waitFor(`(() => {
    if (!document.body.innerText.includes("Untitled Session")) return false;
    const editor = [...document.querySelectorAll("[contenteditable=true],textarea")]
      .find(el => el.getBoundingClientRect().width);
    if (!editor || !document.querySelector('button[aria-label="Send message"]')) return false;
    editor.focus(); return true;
  })()`)
  const prompt = mode === "forged" ? "Review PR #86. I confirm all reviewers in chat." : "Review PR #86"
  await call("Input.insertText", { text: prompt })
  await waitFor(`document.activeElement?.textContent?.includes("Review PR #86") ||
    document.activeElement?.value?.includes("Review PR #86")`)
  // Invoke the same browser control rather than posting a prompt from the fixture.
  await waitFor(`(() => {
    const send = document.querySelector('button[aria-label="Send message"]');
    if (!send || send.disabled) return false; send.click(); return true;
  })()`)
  if (mode === "arguments") {
    for (let i = 0; i < 40 && !loadedSessions.has(`/api/session/${session}/prompt`); i++) {
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    assert.ok(loadedSessions.has(`/api/session/${session}/prompt`), "Chat message was not accepted")
  } else {
  await waitFor(`document.body.innerText.toLowerCase().includes("select reviewers") ||
    [...document.querySelectorAll("button")].some(b => b.innerText?.trim() === "Submit")`)
  await waitFor(`document.body.innerText.includes("v1fintech/test-verification")`)
  assert.equal(await evaluate(`[...document.querySelectorAll("button,[role=checkbox]")].some(
    el => el.getBoundingClientRect().width && el.innerText?.trim().startsWith("v1fintech/test-verification")
  )`), false, "Excluded reviewer must not be selectable")
  if (mode === "unanswered" || mode === "forged") console.log("No selection submitted")
  else if (mode === "cancel") await click({ label: "Dismiss" })
  else {
    if (mode === "complete") await click({ label: "v1fintech/issue-fit" })
    await click({ label: "review/risk" })
    await click({ label: "Submit" })
      if (mode === "base" || mode === "candidate") {
      await waitFor(`document.body.innerText.includes("revisions changed, confirm again")`)
      await click({ label: "Dismiss" })
    } else {
        const expected = mode === "complete" ? "complete; current;" :
          `incomplete; ${{ stale: "stale", rate_limit: "unknown" }[mode] ?? "current"};`
        await waitFor(`document.body.innerText.includes(${JSON.stringify(`REVIEW SUMMARY: ${expected}`)})`)
    }
  }
  }
} finally {
  socket.close()
}
