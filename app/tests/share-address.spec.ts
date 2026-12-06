import os from "node:os";

import { expect, test } from "@playwright/test";

import { lanShareAddress } from "../src/lib/share-server";

function iface(address: string): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: "255.255.255.0",
    family: "IPv4",
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: `${address}/24`,
  };
}

function withInterfaces(interfaces: Record<string, os.NetworkInterfaceInfo[]>, run: () => void): void {
  const real = os.networkInterfaces;
  (os as { networkInterfaces: unknown }).networkInterfaces = () => interfaces;
  try {
    run();
  } finally {
    (os as { networkInterfaces: unknown }).networkInterfaces = real;
  }
}

test("a VPN/overlay adapter does not win over a physical LAN", () => {
  withInterfaces(
    {
      "WireGuard Tunnel": [iface("10.0.0.5")],
      Ethernet: [iface("192.168.1.29")],
    },
    () => {
      expect(lanShareAddress()).toBe("192.168.1.29");
    },
  );
});

test("a ZeroTier address is not preferred to the physical network", () => {
  withInterfaces(
    {
      "ZeroTier One": [iface("10.1.2.3")],
      "Wi-Fi": [iface("192.168.1.50")],
    },
    () => {
      expect(lanShareAddress()).toBe("192.168.1.50");
    },
  );
});