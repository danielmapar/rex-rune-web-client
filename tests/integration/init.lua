rex.action{ name="list_probe", title="Probe", run=function(ctx) return rex.call("session.list", {}) end }
rex.bind("ctrl+g", "list_probe")
rex.bind("ctrl+h", function(ctx, ev) return true end)
