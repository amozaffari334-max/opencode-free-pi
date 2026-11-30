import json
import sys

path, regions = sys.argv[1], sys.argv[2].split(",")
with open(path) as fh:
    state = json.load(fh)
state["psiphon_cycle_visited"] = [r.strip().upper() for r in regions if r.strip()]
state["active_backend"] = "warp"
state["active_socks_host"] = "127.0.0.1"
state["active_socks_port"] = 40000
with open(path, "w") as fh:
    json.dump(state, fh, indent=2, sort_keys=True)
print("marked visited:", state["psiphon_cycle_visited"])
