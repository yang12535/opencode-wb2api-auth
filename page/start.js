magpie.ready.then(({ dark }) => {
  const url = new URL(magpie.service || "http://127.0.0.1:17864/")
  url.searchParams.set("theme", dark ? "dark" : "light")
  location.replace(url.href)
})
