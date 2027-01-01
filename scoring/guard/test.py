#!/usr/bin/env python3
"""Tries the scoring machine's guard on real packets, in network namespaces of its own.

It makes a laptop, a guest on the laptop's bridge, a host on the local network and one on the
internet, loads open.nft and closed.nft on the laptop as they are, and looks at what gets through.
Nothing outside those namespaces is touched: no rule is loaded on the machine it runs on.

Needs root, Linux, ip (iproute2) and nft: sudo python3 scoring/guard/test.py

It says so when the kernel has no IPv6, which is then not tried.

It shows what the rules do by themselves. It does not show how they get on with the other firewall
rules of a real laptop (libvirt's, Docker's, ufw's): check.py, run in the guest, is for that.
"""

import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
TAG = f"scrt{os.getpid()}"
LAPTOP, GUEST, LAN, NET = (f"{TAG}-{name}" for name in ("laptop", "guest", "lan", "net"))

NETWORK = open(os.path.join(HERE, "network.xml"), encoding="utf8").read()
BRIDGE = re.search(r"<bridge name='([^']+)'", NETWORK).group(1)
LAPTOP4 = re.search(r"<ip address='([^']+)'", NETWORK).group(1)
GUEST4 = LAPTOP4.rsplit(".", 1)[0] + ".20"
LAPTOP6, GUEST6 = "fd00:232::1", "fd00:232::20"
LAPTOP_ON_LAN, LAN4 = "192.168.77.1", "192.168.77.2"
LAPTOP_ON_NET, NET4 = "203.0.113.1", "203.0.113.2"
LAPTOP_ON_NET6, NET6 = "2001:db8::1", "2001:db8::2"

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

children = []
failures = []


def sh(*command):
    subprocess.run(command, check=True, capture_output=True, text=True)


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
    address(LAN, "eth0", f"{LAN4}/24")
    address(NET, "eth0", f"{NET4}/24", f"{NET6}/64")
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
    ("guest to port 67 from another port", GUEST, LAPTOP4, 67, "udp", 0),
    ("laptop to the guest", LAPTOP, GUEST4, 22, "tcp", 0),
    ("local network to the guest", LAN, GUEST4, 22, "tcp", 0),
    ("local network to the internet", LAN, NET4, 443, "tcp", 0),
    ("local network to the laptop", LAN, LAPTOP_ON_LAN, 22, "tcp", 0),
    ("laptop to the internet", LAPTOP, NET4, 443, "tcp", 0),
)


def look(state, opened):
    """Everything is refused but the places named. Nothing may be silent, asked at this pace."""
    for what, name, host, port, proto, source in PLACES:
        if ":" in host and not IPV6:
            continue
        if proto == "udp":
            # The kernel sends a host about one refusal a second for anything but TCP, after a first few.
            time.sleep(1.2)
        expect(f"{state}: {what}", "open" if what in opened else "refused", probe(name, host, port, proto, source))


def load(name):
    inside(LAPTOP, "nft", "-f", os.path.join(HERE, name))


def main():
    build()
    look("no guard", {what for what, *_ in PLACES})

    untouched = {
        "guest asking the laptop for an address",
        "laptop to the guest",
        "local network to the internet",
        "local network to the laptop",
        "laptop to the internet",
    }
    load("open.nft")
    look(
        "open",
        untouched
        | {
            "guest to the internet",
            "guest to the internet, udp",
            "guest to the laptop's name lookup",
            "guest to the laptop's name lookup, tcp",
        },
    )

    outward, lookup, inward = hold(GUEST, NET4, 443), hold(GUEST, LAPTOP4, 53), hold(LAPTOP, GUEST4, 22)
    for what, held in (("outward", outward), ("name lookup", lookup), ("from the laptop", inward)):
        expect(f"open: connection held, {what}", "open", use(held))
    load("closed.nft")
    look("closed", untouched)
    expect("closed: connection made before, outward", "closed", use(outward))
    expect("closed: connection made before, name lookup", "closed", use(lookup))
    expect("closed: connection made before, from the laptop", "open", use(inward))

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


try:
    main()
finally:
    for child in children:
        child.kill()
    for name in (LAPTOP, GUEST, LAN, NET):
        subprocess.run(["ip", "netns", "del", name], check=False, capture_output=True)
if not IPV6:
    print("IPv6 was NOT tried: this kernel does not have it")
print(f"{len(failures)} failed" if failures else "all as wanted")
sys.exit(1 if failures else 0)
