#!/usr/bin/env python3
"""Looks from inside the scoring machine at what the laptop's guard lets through.

  python3 check.py open   <the laptop's local address> <another local address>
  python3 check.py closed <the laptop's local address> <another local address>

Give the laptop's own address on the local network and that of something else there that answers,
such as the router. Exit 0 when everything is as that guard should have it, 1 when something is
not, 2 when it was called wrongly. Anything but 0 means: stop.
"""

import errno
import ipaddress
import socket
import sys
import time

LAPTOP = "192.168.232.1"  # the address of the bridge in network.xml
REFUSED = (errno.ECONNREFUSED, errno.EACCES, errno.EHOSTUNREACH, errno.ENETUNREACH)


def tcp(host, port):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_STREAM) as s:
            s.settimeout(5)
            s.connect((host, port))
        return "open"
    except TimeoutError:
        return "silent"
    except OSError as error:
        return "refused" if error.errno in REFUSED else f"error: {error}"


def lookup():
    """Asks the laptop for the address of example.com, as any program in the guest would."""
    question = b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01"
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(5)
            s.connect((LAPTOP, 53))
            s.send(question)
            return "open" if s.recv(512)[:2] == question[:2] else "error: another answer"
    except TimeoutError:
        return "silent"
    except OSError as error:
        return "refused" if error.errno in REFUSED else f"error: {error}"


def main(arguments):
    if len(arguments) != 3 or arguments[0] not in ("open", "closed"):
        print(__doc__, file=sys.stderr)
        return 2
    state, own, other = arguments
    try:
        for address in (own, other):
            if not ipaddress.IPv4Address(address).is_private:
                raise ValueError
    except ValueError:
        print("both addresses must be IPv4 addresses of a local network", file=sys.stderr)
        return 2
    time.sleep(2)  # refusals of a lookup are sent about once a second
    inside = "open" if state == "open" else "refused"
    looks = [
        ("the internet", tcp("1.1.1.1", 443), inside),
        ("the internet, IPv6", tcp("2606:4700:4700::1111", 443), "refused"),
        ("the laptop's name lookup", lookup(), inside),
        ("the laptop, ssh", tcp(LAPTOP, 22), "refused"),
        ("the laptop's local address, ssh", tcp(own, 22), "refused"),
        ("the local network, port 80", tcp(other, 80), "refused"),
        ("the local network, port 443", tcp(other, 443), "refused"),
    ]
    for what, got, wanted in looks:
        print(f"{'ok  ' if got == wanted else 'FAIL'} {what}: {got}" + ("" if got == wanted else f", not {wanted}"))
    wrong = sum(got != wanted for _, got, wanted in looks)
    print(f"{wrong} wrong: stop" if wrong else f"as {state}.nft should have it")
    return 1 if wrong else 0


sys.exit(main(sys.argv[1:]))
