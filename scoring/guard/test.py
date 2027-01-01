#!/usr/bin/env python3
"""Tries the scoring machine's guard on real packets, in network namespaces of its own.

It makes a laptop, a guest on the laptop's bridge, a host on the local network and one on the
internet, loads open.nft and closed.nft on the laptop as they are, and looks at what gets through:
ordinary connections, connections made before a guard was loaded, and packets with a forged
source. It also runs check.py in the guest, with the guard it asks for, with another and with none.
Nothing outside those namespaces is touched: no rule is loaded on the machine it runs on.

Needs root, Linux, ip (iproute2) and nft: sudo python3 scoring/guard/test.py [--no-ipv6]

Where the kernel has no IPv6 it exits 3, unless --no-ipv6 says that is known.

It shows what the rules do by themselves. It does not show how they get on with the other firewall
rules of a real laptop (libvirt's, Docker's, ufw's): check.py, run in the guest, is for that.
"""

import os
import re
import signal
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TAG = f"scrt{os.getpid()}"
LAPTOP, GUEST, LAN, NET = (f"{TAG}-{name}" for name in ("laptop", "guest", "lan", "net"))

NETWORK = open(os.path.join(HERE, "network.xml"), encoding="utf8").read()
BRIDGE = re.search(r"<bridge name='([^']+)'", NETWORK).group(1)
LAPTOP4 = re.search(r"<ip address='([^']+)'", NETWORK).group(1)
GUEST4 = re.search(r"ip saddr (\S+) accept", open(os.path.join(HERE, "closed.nft"), encoding="utf8").read()).group(1)
LAPTOP6, GUEST6 = "fd00:232::1", "fd00:232::20"
LAPTOP_ON_LAN, LAN4 = "192.168.77.1", "192.168.77.2"
# The same host again, at an address in each of the other ranges that are not the internet.
LANS = ("10.77.0.2", "100.64.77.2", "169.254.77.2", "172.20.77.2", "240.77.0.2")
LAPTOP_ON_NET, NET4 = "203.0.113.1", "203.0.113.2"
LAPTOP_ON_NET6, NET6 = "2001:db8::1", "2001:db8::2"
PUBLIC = "1.1.1.1"  # what check.py takes for the internet

SERVER = """
import socket, sys, threading
family = socket.AF_INET6 if ':' in sys.argv[1] else socket.AF_INET
kind = socket.SOCK_STREAM if sys.argv[3] == 'tcp' else socket.SOCK_DGRAM
s = socket.socket(family, kind)
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind((sys.argv[1], int(sys.argv[2])))
def echo(c):
    while (d := c.recv(99)):
        c.sendall(d)
if kind == socket.SOCK_STREAM:
    s.listen()
    while True:
        threading.Thread(target=echo, args=(s.accept()[0],), daemon=True).start()
while True:
    d, a = s.recvfrom(99)
    s.sendto(d, a)
"""

# A packet with a source that is not the guest's: argv is source, source port, target, target port.
FORGE = """
import socket, struct, sys
source, sport, target, dport = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
body = b'FORGED'
udp = struct.pack('!HHHH', sport, dport, 8 + len(body), 0) + body
ip = struct.pack('!BBHHHBBH4s4s', 69, 0, 0, 1, 0, 64, 17, 0, socket.inet_aton(source), socket.inet_aton(target))
socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_RAW).sendto(ip + udp, (target, 0))
"""

# Says whether any ICMP message that arrives in two seconds has the forged packet in it.
LISTEN = """
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
print('ready', flush=True)
end, seen = time.time() + 2, False
while (left := end - time.time()) > 0:
    s.settimeout(left)
    try:
        seen = seen or b'FORGED' in s.recv(2000)
    except TimeoutError:
        break
print('arrived' if seen else 'nothing')
"""

# A socket of the laptop's own, talking to the internet host, that the guest tries to speak into.
VICTIM = """
import socket, sys, time
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.bind((sys.argv[1], 5555)); s.connect((sys.argv[2], 9))
s.settimeout(2)
s.send(b'x'); s.recv(9)
print('ready', flush=True)
try:
    print('arrived' if s.recv(99) == b'FORGED' else 'other')
except TimeoutError:
    print('nothing')
"""

PING = """
import socket, struct, sys
s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
s.settimeout(1.5)
head = struct.pack('!BBHHH', 8, 0, 0, 7, 1)
total = sum(struct.unpack('!4H', head))
s.sendto(struct.pack('!BBHHH', 8, 0, ~(total + (total >> 16)) & 0xFFFF, 7, 1), (sys.argv[1], 0))
try:
    while True:
        d = s.recv(999)
        if d[20] == 0 and d[24:26] == struct.pack('!H', 7):
            print('open'); break
        if d[20] == 3:
            print('refused'); break
except TimeoutError:
    print('silent')
"""

# Prints open, refused or silent: refused at once is what the tool needs, silent makes it wait.
PROBE = """
import errno, socket, sys
host, port, proto, source = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4])
family = socket.AF_INET6 if ':' in host else socket.AF_INET
s = socket.socket(family, socket.SOCK_STREAM if proto == 'tcp' else socket.SOCK_DGRAM)
s.settimeout(1.5)
if source:
    s.bind(('', source))
try:
    s.connect((host, port))
    s.send(b'x')
    print('open' if s.recv(9) == b'x' else 'refused')
except TimeoutError:
    print('silent')
except OSError as e:
    refused = (errno.ECONNREFUSED, errno.EACCES, errno.EHOSTUNREACH, errno.ENETUNREACH, errno.ECONNRESET)
    print('refused' if e.errno in refused else f'error {e}')
"""

# A connection made under one guard and used under the next.
HELD = """
import socket, sys
s = socket.create_connection((sys.argv[1], int(sys.argv[2])), 2)
s.settimeout(1.5)
for _ in sys.stdin:
    try:
        s.send(b'x')
        print('open' if s.recv(9) == b'x' else 'closed', flush=True)
    except OSError:
        print('closed', flush=True)
"""

IPV6 = os.path.exists("/proc/sys/net/ipv6")
if not IPV6 and "--no-ipv6" not in sys.argv[1:]:
    print("this kernel has no IPv6, so those rules cannot be tried; --no-ipv6 tries the others", file=sys.stderr)
    sys.exit(3)

children = []
failures = []


def sh(*command):
    done = subprocess.run(command, check=False, capture_output=True, text=True)
    if done.returncode:
        raise SystemExit(f"{' '.join(command)}: {done.stderr.strip()}")


def inside(name, *command):
    sh("ip", "netns", "exec", name, *command)


def serve(name, host, port, proto):
    children.append(
        subprocess.Popen(["ip", "netns", "exec", name, sys.executable, "-I", "-c", SERVER, host, str(port), proto])
    )


def probe(name, host, port, proto="tcp", source=0):
    done = subprocess.run(
        ["ip", "netns", "exec", name, sys.executable, "-I", "-c", PROBE, host, str(port), proto, str(source)],
        capture_output=True,
        text=True,
        check=False,
    )
    return done.stdout.strip() or done.stderr.strip()


def run(name, script, *arguments):
    """The output of a script run to its end in a namespace."""
    done = subprocess.run(
        ["ip", "netns", "exec", name, sys.executable, "-I", "-c", script, *map(str, arguments)],
        capture_output=True,
        text=True,
        check=False,
    )
    return done.stdout.strip() or done.stderr.strip()


def during(name, script, arguments, action):
    """Starts a script, acts once it says it is ready, and gives its last word."""
    child = subprocess.Popen(
        ["ip", "netns", "exec", name, sys.executable, "-I", "-c", script, *arguments], stdout=subprocess.PIPE, text=True
    )
    children.append(child)
    if child.stdout.readline().strip() != "ready":
        return "never ready"
    action()
    return child.communicate()[0].strip()


def forged(state):
    """A forged source must neither carry data out in a refusal, nor pass for an answer."""
    for strictness in (0, 2, 1):
        for interface in ("all", BRIDGE):
            inside(LAPTOP, "sysctl", "-qw", f"net.ipv4.conf.{interface}.rp_filter={strictness}")
        time.sleep(1.5)
        for what, receiver, source, target in (
            ("internet", NET, NET4, LAPTOP4),
            ("local network", LAN, LAN4, LAPTOP4),
            ("internet, sent on", NET, NET4, LAN4),
        ):
            got = during(receiver, LISTEN, [], lambda a=source, b=target: run(GUEST, FORGE, a, 9, b, 9))
            yield f"{state}, rp_filter {strictness}: forged, data out to the {what}", got
        got = during(
            LAPTOP, VICTIM, [LAPTOP_ON_NET, NET4], lambda: run(GUEST, FORGE, NET4, 9, LAPTOP_ON_NET, 5555)
        )
        yield f"{state}, rp_filter {strictness}: forged, data into the laptop's connection", got


def check(state):
    done = subprocess.run(
        ["ip", "netns", "exec", GUEST, sys.executable, "-I", os.path.join(HERE, "check.py"), state, LAPTOP_ON_LAN],
        capture_output=True,
        text=True,
        check=False,
    )
    if done.returncode not in (0, 1):
        raise SystemExit(f"check.py: {done.stderr.strip()}")
    return done


def hold(name, host, port):
    child = subprocess.Popen(
        ["ip", "netns", "exec", name, sys.executable, "-I", "-c", HELD, host, str(port)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    children.append(child)
    return child


def use(child):
    child.stdin.write("\n")
    child.stdin.flush()
    return child.stdout.readline().strip()


def expect(what, wanted, got):
    print(f"{'ok  ' if got == wanted else 'FAIL'} {what}: {got}" + ("" if got == wanted else f", not {wanted}"))
    if got != wanted:
        failures.append(what)


def cable(a, a_if, b, b_if):
    sh("ip", "link", "add", a_if, "netns", a, "type", "veth", "peer", "name", b_if, "netns", b)
    inside(a, "ip", "link", "set", a_if, "up")
    inside(b, "ip", "link", "set", b_if, "up")


def address(name, interface, *addresses):
    for each in addresses:
        if ":" in each and not IPV6:
            continue
        inside(name, "ip", "addr", "add", each, "dev", interface, *(["nodad"] if ":" in each else []))


def build():
    for name in (LAPTOP, GUEST, LAN, NET):
        sh("ip", "netns", "add", name)
        inside(name, "ip", "link", "set", "lo", "up")
        if IPV6:
            for each in ("all", "default"):
                inside(name, "sysctl", "-qw", f"net.ipv6.conf.{each}.disable_ipv6=0")
    inside(LAPTOP, "ip", "link", "add", BRIDGE, "type", "bridge")
    inside(LAPTOP, "ip", "link", "set", BRIDGE, "up")
    cable(LAPTOP, "tap0", GUEST, "eth0")
    inside(LAPTOP, "ip", "link", "set", "tap0", "master", BRIDGE)
    cable(LAPTOP, "lan0", LAN, "eth0")
    cable(LAPTOP, "net0", NET, "eth0")
    address(LAPTOP, BRIDGE, f"{LAPTOP4}/24", f"{LAPTOP6}/64")
    address(LAPTOP, "lan0", f"{LAPTOP_ON_LAN}/24")
    address(LAPTOP, "net0", f"{LAPTOP_ON_NET}/24", f"{LAPTOP_ON_NET6}/64")
    address(GUEST, "eth0", f"{GUEST4}/24", f"{GUEST6}/64")
    address(LAN, "eth0", f"{LAN4}/24", *(f"{each}/24" for each in LANS))
    for each in LANS:
        inside(LAPTOP, "ip", "route", "add", f"{each}/32", "dev", "lan0")
    address(NET, "eth0", f"{NET4}/24", f"{PUBLIC}/32", f"{NET6}/64")
    inside(LAPTOP, "ip", "route", "add", "default", "via", NET4)
    inside(GUEST, "ip", "route", "add", "default", "via", LAPTOP4)
    for name, back in ((LAN, LAPTOP_ON_LAN), (NET, LAPTOP_ON_NET)):
        inside(name, "ip", "route", "add", "default", "via", back)
    inside(LAPTOP, "sysctl", "-qw", "net.ipv4.ip_forward=1")
    if IPV6:
        inside(GUEST, "ip", "-6", "route", "add", "default", "via", LAPTOP6)
        inside(NET, "ip", "-6", "route", "add", "default", "via", LAPTOP_ON_NET6)
        inside(LAPTOP, "sysctl", "-qw", "net.ipv6.conf.all.forwarding=1")
    for name, host, port, proto in (
        (LAPTOP, LAPTOP4, 22, "tcp"),
        (LAPTOP, LAPTOP4, 53, "tcp"),
        (LAPTOP, LAPTOP4, 53, "udp"),
        (LAPTOP, LAPTOP4, 67, "udp"),
        (NET, PUBLIC, 443, "tcp"),
        *((LAN, each, 80, "tcp") for each in LANS),
        (LAPTOP, LAPTOP4, 9, "udp"),
        (LAPTOP, LAPTOP6, 22, "tcp"),
        (LAPTOP, LAPTOP_ON_LAN, 22, "tcp"),
        (GUEST, GUEST4, 22, "tcp"),
        (LAN, LAN4, 80, "tcp"),
        (LAN, LAN4, 9, "udp"),
        (NET, NET4, 443, "tcp"),
        (NET, NET4, 9, "udp"),
        (NET, NET6, 443, "tcp"),
    ):
        if IPV6 or ":" not in host:
            serve(name, host, port, proto)
    time.sleep(1.5)


PLACES = (
    ("guest to the internet", GUEST, NET4, 443, "tcp", 0),
    ("guest to the internet, udp", GUEST, NET4, 9, "udp", 0),
    ("guest to the internet, IPv6", GUEST, NET6, 443, "tcp", 0),
    ("guest to the local network", GUEST, LAN4, 80, "tcp", 0),
    ("guest to the local network, udp", GUEST, LAN4, 9, "udp", 0),
    ("guest to the laptop", GUEST, LAPTOP4, 22, "tcp", 0),
    ("guest to the laptop, udp", GUEST, LAPTOP4, 9, "udp", 0),
    ("guest to the laptop, IPv6", GUEST, LAPTOP6, 22, "tcp", 0),
    ("guest to the laptop's other address", GUEST, LAPTOP_ON_LAN, 22, "tcp", 0),
    ("guest to the laptop's name lookup", GUEST, LAPTOP4, 53, "udp", 0),
    ("guest to the laptop's name lookup, tcp", GUEST, LAPTOP4, 53, "tcp", 0),
    ("guest asking the laptop for an address", GUEST, LAPTOP4, 67, "udp", 68),
    *((f"guest to the local network, {each}", GUEST, each, 80, "tcp", 0) for each in LANS),
    ("laptop to the guest", LAPTOP, GUEST4, 22, "tcp", 0),
    ("local network to the guest", LAN, GUEST4, 22, "tcp", 0),
    ("local network to the internet", LAN, NET4, 443, "tcp", 0),
    ("local network to the laptop", LAN, LAPTOP_ON_LAN, 22, "tcp", 0),
    ("laptop to the internet", LAPTOP, NET4, 443, "tcp", 0),
)


def look(state, opened):
    """Everything is refused but the places named, and refused at once when asked at this pace."""
    for what, name, host, port, proto, source in PLACES:
        if ":" in host and not IPV6:
            continue
        if proto == "udp":
            # The kernel sends a host about one refusal a second for anything but TCP, after a first few.
            time.sleep(1.2)
        # The guest has no IPv6 on the real machine; a packet of it is forged, and dropped like one.
        wanted = "open" if what in opened else "silent" if ":" in host else "refused"
        expect(f"{state}: {what}", wanted, probe(name, host, port, proto, source))
    for what, host in (("internet", NET4), ("local network", LAN4), ("laptop", LAPTOP4)):
        time.sleep(1.2)
        allowed = state == "no guard" or (state == "open" and host == NET4)
        expect(f"{state}: guest pings the {what}", "open" if allowed else "refused", run(GUEST, PING, host))


def load(name):
    inside(LAPTOP, "nft", "-f", os.path.join(HERE, name))


def load_text(rules):
    done = subprocess.run(
        ["ip", "netns", "exec", LAPTOP, "nft", "-f", "-"], input=rules, capture_output=True, text=True, check=False
    )
    if done.returncode:
        raise SystemExit(f"nft: {done.stderr.strip()}")


def early(state):
    """Connections made with no guard must end when one is loaded, but for the laptop's own."""
    subprocess.run(
        ["ip", "netns", "exec", LAPTOP, "nft", "delete", "table", "inet", "scoring_guard"], capture_output=True, check=False
    )
    places = (
        ("guest to the laptop", GUEST, LAPTOP4, 22),
        ("guest to the local network", GUEST, LAN4, 80),
        ("local network to the guest", LAN, GUEST4, 22),
    )
    held = [(what, hold(name, host, port)) for what, name, host, port in places]
    for what, each in held:
        expect(f"no guard: connection held, {what}", "open", use(each))
    load(f"{state}.nft")
    for what, each in held:
        expect(f"{state}: connection made before, {what}", "closed", use(each))


def main():
    build()
    # A real laptop follows connections whether the guard is there or not: libvirt's rules need it.
    load_text(
        "table inet follow {\n chain watch {\n"
        "  type filter hook prerouting priority 0; policy accept;\n  ct state new accept\n }\n}\n"
    )
    look("no guard", {what for what, *_ in PLACES})
    # Without its source chain the guard must let the forged packets through, or the test could
    # not see them stopped.
    rules = open(os.path.join(HERE, "closed.nft"), encoding="utf8").read()
    weak = rules.replace("type filter hook prerouting priority raw; policy accept;\n", "", 1)
    if weak == rules:
        raise SystemExit("closed.nft has no source chain to take away")
    load_text(weak)
    for what, got in forged("no source chain"):
        if "rp_filter 0" in what:
            expect(what, "arrived", got)
    inside(LAPTOP, "nft", "delete", "table", "inet", "scoring_guard")
    expect("check.py asked for open with no guard", 1, check("open").returncode)
    expect("check.py asked for closed with no guard", 1, check("closed").returncode)

    untouched = {
        "laptop to the guest",
        "local network to the internet",
        "local network to the laptop",
        "laptop to the internet",
    }
    early("open")
    look("open", untouched | {"guest to the internet", "guest to the internet, udp"})
    for what, got in forged("open"):
        expect(what, "nothing", got)
    done = check("open")
    expect("check.py asked for open", 0, done.returncode)
    if done.returncode:
        print(done.stdout)
    expect("check.py asked for closed, with open loaded", 1, check("closed").returncode)

    outward, inward = hold(GUEST, NET4, 443), hold(LAPTOP, GUEST4, 22)
    for what, held in (("outward", outward), ("from the laptop", inward)):
        expect(f"open: connection held, {what}", "open", use(held))
    load("closed.nft")
    look("closed", untouched)
    expect("closed: connection made before, outward", "closed", use(outward))
    expect("closed: connection made before, from the laptop", "open", use(inward))

    for what, got in forged("closed"):
        expect(what, "nothing", got)
    done = check("closed")
    expect("check.py asked for closed", 0, done.returncode)
    if done.returncode:
        print(done.stdout)
    expect("check.py asked for open, with closed loaded", 1, check("open").returncode)

    early("closed")

    # Loading a guard must not remove the other one's rules, nor a rule of anyone else.
    inside(LAPTOP, "nft", "add", "table", "inet", "ablation_guard")
    load("open.nft")
    load("closed.nft")
    tables = subprocess.run(
        ["ip", "netns", "exec", LAPTOP, "nft", "list", "tables"], capture_output=True, text=True, check=True
    ).stdout
    expect("the agent machine's guard is still loaded", True, "ablation_guard" in tables)
    expect("there is one scoring guard", 1, tables.count("scoring_guard"))
    expect("closed again: guest to the internet", "refused", probe(GUEST, NET4, 443))


signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
try:
    main()
finally:
    for child in children:
        child.kill()
    for name in (LAPTOP, GUEST, LAN, NET):
        subprocess.run(["ip", "netns", "del", name], check=False, capture_output=True)
if failures:
    print(f"{len(failures)} failed")
else:
    print("all as wanted" if IPV6 else "all as wanted, but IPv6 was NOT tried")
sys.exit(1 if failures else 0)
