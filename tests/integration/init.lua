rex.action{ name="list_probe", title="Probe", run=function(ctx) return rex.call("session.list", {}) end }
rex.bind("ctrl+g", "list_probe")
rex.bind("ctrl+h", function(ctx, ev) return true end)
rex.bind("ctrl+7", function(ctx, ev) return true end)
rex.bind("ctrl+up", function(ctx, ev) return true end)
rex.bind("ctrl+/", function(ctx, ev) return true end)
rex.bind("ctrl+y", function(ctx, ev) return false end)
rex.bind("ctrl+b>x", function(ctx, ev) return true end)
