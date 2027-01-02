#!/usr/bin/env python3
"""Looks from inside the scoring machine at what the laptop's guard lets through.

  python3 check.py open   <the laptop's address on the local network>
  python3 check.py closed <the laptop's address on the local network>

It cannot see every rule: loaded.sh, on the laptop, compares them all.

That nothing answers does not show a guard: nothing may be listening. So each place is asked with a
packet that only the guard refuses in the way it does, and the place counts as guarded only when
that refusal comes back. Exit 0 when everything is as that guard should have it, 1 when something
is not, 2 when it was called wrongly. Anything but 0 means: stop.
"""

import ipaddress
import socket
import struct
import sys
import time

LAPTOP = "192.168.232.1"  # the address of the bridge in network.xml
PUBLIC = "1.1.1.1"
IP_RECVERR = 11
NET_PROHIBITED = (3, 9)  # the type and code of the refusal in open.nft and closed.nft


def refusal(host, own=False):
    """Who refuses a packet to this address, and how: guard, or what came back instead."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.setsockopt(socket.IPPROTO_IP, IP_RECVERR, 1)
        for _ in range(3):
            # The laptop's kernel sends about one refusal a second.
            time.sleep(1.2)
            try:
                s.sendto(b"x", (host, 33434))
                time.sleep(0.3)
                _, notes, _, _ = s.recvmsg(64, 512, socket.MSG_ERRQUEUE | socket.MSG_DONTWAIT)
            except BlockingIOError:
                continue
            except OSError as error:
                return f"not sent: {error.strerror}"
            for level, kind, data in notes:
                if (level, kind) == (socket.IPPROTO_IP, IP_RECVERR) and len(data) >= 24:
                    # struct sock_extended_err, then the address of whoever sent the refusal.
                    found = struct.unpack_from("BB", data, 5)
                    # The laptop refuses a packet to another of its own addresses from that address.
                    by = socket.inet_ntoa(data[20:24])
                    return "guard" if found == NET_PROHIBITED and by in ((LAPTOP, host) if own else (LAPTOP,)) else f"refused by {by}, code {found[1]}"
    return "no refusal"


def connect(host, port=443):
    try:
        with socket.create_connection((host, port), 5):
            return "open"
    except TimeoutError:
        return "silent"
    except OSError as error:
        return error.strerror or str(error)


def ipv6():
    """The guest is to have no IPv6 to the outside, so there is nothing to ask the guard with."""
    try:
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as s:
            s.settimeout(5)
            s.connect(("2606:4700:4700::1111", 443))
        return "open"
    except OSError:
        return "none"


def main(arguments):
    if len(arguments) != 2 or arguments[0] not in ("open", "closed"):
        print(__doc__, file=sys.stderr)
        return 2
    state, own = arguments
    try:
        if not ipaddress.IPv4Address(own).is_private:
            raise ValueError
    except ValueError:
        print("the laptop's address must be an IPv4 address of a local network", file=sys.stderr)
        return 2
    looks = [
        ("the laptop", refusal(LAPTOP), "guard"),
        ("the laptop's local address", refusal(own, own=True), "guard"),
        *(
            (f"a local address, {each}", refusal(each), "guard")
            for each in ("10.99.99.99", "172.30.99.99", "192.168.99.99", "169.254.169.254", "100.99.99.99")
        ),
        # No host is at the last address, so only a guard can refuse there.
        *(
            (f"{name}, tcp {port}", connect(host, port), "Connection refused")
            for name, host in (("the laptop", LAPTOP), ("the laptop's local address", own), ("192.168.99.99", "192.168.99.99"))
            for port in (22, 53, 80, 443)
        ),
        ("IPv6", ipv6(), "none"),
    ]
    if state == "open":
        looks.append(("a public address", connect(PUBLIC), "open"))
    else:
        looks.append(("a public address", refusal(PUBLIC), "guard"))
        looks += [(f"a public address, tcp {port}", connect(PUBLIC, port), "Connection refused") for port in (53, 80, 443)]
    for what, got, wanted in looks:
        print(f"{'ok  ' if got == wanted else 'FAIL'} {what}: {got}" + ("" if got == wanted else f", not {wanted}"))
    wrong = sum(got != wanted for _, got, wanted in looks)
    print(f"{wrong} wrong: stop" if wrong else f"as {state}.nft should have it")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
