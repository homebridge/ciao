import assert from "node:assert/strict";
import type { Mock } from "node:test";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import os from "os";
import type { PublishCallback, ServiceOptions, ServiceTxt } from "./CiaoService.ts";
import { CiaoService, InternalServiceEvent, ServiceState, ServiceType } from "./CiaoService.ts";
import { DNSLabelCoder } from "./coder/DNSLabelCoder.ts";
import { DNSPacket, QType, RClass, RType } from "./coder/DNSPacket.ts";
import { Question } from "./coder/Question.ts";
import { AAAARecord } from "./coder/records/AAAARecord.ts";
import type { NetworkChange } from "./MDNSServer.ts";
import type { NetworkInterface } from "./NetworkManager.ts";
import { NetworkManager } from "./NetworkManager.ts";
import { dnsLowerCase } from "./util/dns-equal.ts";
import { escapeLabel, splitLabels, wireLength } from "./util/dns-labels.ts";
import { FakeClock } from "./fake-clock.helpers.ts";

// The types the address NSEC of en0 lists, for a service whose records are built from an interface map holding en0 with the addresses given, or undefined
// when the service holds no NSEC there.
function addressNSECTypes(addresses: Partial<NetworkInterface>, options: Partial<ServiceOptions> = {}): RType[] | undefined {
  const en0: NetworkInterface = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ...addresses };
  const networkManager = { getInterfaceMap: () => new Map([[ en0.name, en0 ]]) } as unknown as NetworkManager;
  const service = new CiaoService(networkManager, {
    name: "Test Service",
    type: "http",
    port: 4711,
    ...options,
  });
  service.rebuildServiceRecords();

  const record = service.addressNSECRecord("en0");
  if (!record) {
    return undefined;
  }

  const types: RType[] = [];
  for (const window of record.rrTypeWindows) {
    types.push(...window.rrtypes);
  }
  return types;
}

describe("CiaoService", () => {
  describe("addressNSECRecord", () => {
    it("should assert A and AAAA records", () => {
      assert.deepEqual(addressNSECTypes({ ipv4: "192.0.2.1", ipv6: "fe80::1" }), [RType.A, RType.AAAA]);
    });

    it("should not assert AAAA records when IPv6 is disabled", () => {
      // RFC 6762 6.1.: the bitmap lists the types which do exist for the name. Listing AAAA
      // without having such a record leaves a querier waiting for an answer that never comes.
      assert.deepEqual(addressNSECTypes({ ipv4: "192.0.2.1", ipv6: "fe80::1" }, { disabledIpv6: true }), [RType.A]);
    });

    // The bitmap is read from the records the service holds on the interface, so an interface carrying one address type lists that type alone, any of
    // the link-local, routable and unique local addresses standing for AAAA, and an interface carrying neither has no address NSEC.
    for (const [ label, addresses, expected ] of [
      ["an IPv4-only interface", { ipv4: "192.0.2.1" }, [RType.A]],
      ["an interface with only a link-local IPv6 address", { ipv6: "fe80::1" }, [RType.AAAA]],
      ["an interface with only a routable IPv6 address", { globallyRoutableIpv6: "2001:db8::1" }, [RType.AAAA]],
      ["an interface with only a unique local IPv6 address", { uniqueLocalIpv6: "fd00::1" }, [RType.AAAA]],
      ["an interface with no address", {}, undefined],
    ] satisfies [string, Partial<NetworkInterface>, RType[] | undefined][]) {
      it(`should list the address types ${label} carries`, () => {
        assert.deepEqual(addressNSECTypes(addresses), expected);
      });
    }
  });

  describe("sharesAddressRecordsWith (#20)", () => {
    beforeEach(() => {
      // an IP address restriction is resolved to the interface holding it, which must not depend on this machine
      mock.method(NetworkManager, "resolveInterface", () => "en1");
    });

    afterEach(() => {
      mock.reset();
    });

    function makeService(options: Partial<ServiceOptions> = {}): CiaoService {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      return new CiaoService(networkManager, { name: "Test Service", type: "http", port: 4711, ...options });
    }

    it("should share when neither service restricts its addresses", () => {
      assert.equal(makeService().sharesAddressRecordsWith(makeService({ type: "ipp" })), true);
    });

    it("should share when both restrict to the same addresses, in any order", () => {
      const a = makeService({ restrictedAddresses: ["en0", "192.168.1.2", "192.168.1.3"] });
      const b = makeService({ restrictedAddresses: ["192.168.1.3", "192.168.1.2", "en0"] });
      assert.equal(a.sharesAddressRecordsWith(b), true);
    });

    it("should not share when only one service disables IPv6", () => {
      assert.equal(makeService().sharesAddressRecordsWith(makeService({ disabledIpv6: true })), false);
    });

    it("should not share when only one service restricts its addresses", () => {
      assert.equal(makeService().sharesAddressRecordsWith(makeService({ restrictedAddresses: ["en0"] })), false);
    });

    it("should not share when the services are restricted to different addresses", () => {
      const a = makeService({ restrictedAddresses: ["192.168.1.2"] });
      const b = makeService({ restrictedAddresses: ["192.168.1.3"] });
      assert.equal(a.sharesAddressRecordsWith(b), false);
    });
  });

  describe("advertisesOnInterface", () => {
    // The MDNSServer names an interface's IPv6 socket "<name>/6" and asks with that name before it
    // probes, announces or answers there; restrictedAddresses is keyed by the interface's own name.
    function restrictedTo(name: string): CiaoService {
      const networkInterface: NetworkInterface = {
        name: "eth0",
        loopback: false,
        mac: "00:00:00:00:00:00",
        ipv4: "192.0.2.1",
        ip4Netmask: "255.255.255.0",
        ipv4Netaddress: "192.0.2.0",
        ipv6: "fe80::1",
        ipv6Netmask: "ffff:ffff:ffff:ffff::",
      };
      const networkManager = {
        getInterfaceMap: () => new Map([[networkInterface.name, networkInterface]]),
      } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, {
        name: "Test Service",
        type: "http",
        port: 4711,
        restrictedAddresses: [name],
      });
      service.rebuildServiceRecords();
      return service;
    }

    it("should advertise on the IPv6 socket of an interface it is restricted to", () => {
      const service = restrictedTo("eth0");
      assert.equal(service.advertisesOnInterface("eth0"), true);
      assert.equal(service.advertisesOnInterface("eth0/6"), true);
      assert.equal(service.advertisesOnInterface("eth0/6", true), true);
    });

    it("should not advertise on the IPv6 socket of an interface it isn't restricted to", () => {
      const service = restrictedTo("eth1");
      assert.equal(service.advertisesOnInterface("eth0/6", true), false);
    });
  });

  describe("IPv6 address spelling", () => {
    // A routable address whose only zero hextet is a lone one, which RFC 5952 keeps as "0" and a shortener compressing it to "::" would spell another way.
    const routableAddress = "2001:db8:1234:0:abcd:ef01:2345:6789";
    let networkManager: NetworkManager | undefined;

    afterEach(() => {
      networkManager?.shutdown();
      networkManager = undefined;
      mock.reset();
    });

    // A NetworkManager restricted to eth0 by name, so no platform command runs, reading its interface map from an operating system that reports an IPv4
    // address and one IPv6 address on eth0, the IPv6 one in the spelling and scope given.
    async function managerReporting(address: string, scopeid: number): Promise<NetworkManager> {
      mock.method(os, "networkInterfaces", () => ({
        eth0: [
          { address: "192.0.2.1", cidr: "192.0.2.1/24", family: "IPv4", internal: false, mac: "00:00:5e:00:53:01", netmask: "255.255.255.0" },
          { address: address, cidr: address + "/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid: scopeid },
        ],
        lo: [
          { address: "127.0.0.1", cidr: "127.0.0.1/8", family: "IPv4", internal: true, mac: "00:00:00:00:00:00", netmask: "255.0.0.0" },
        ],
      }));

      networkManager = new NetworkManager({ interface: "eth0" });
      await networkManager.waitForInit();
      return networkManager;
    }

    // The address text of the AAAA record decoded from an address's 16 bytes, given as hex, as a record received from the network carries it.
    function receivedAddress(hex: string): string {
      const header = { name: "Test-Service.local.", type: RType.AAAA, class: RClass.IN, ttl: 120, flushFlag: true };
      return AAAARecord.decodeData(new DNSLabelCoder(), header, Buffer.from(hex, "hex"), 0).data.ipAddress;
    }

    // Each interface-map field's address is reported in Node's own spelling and in a lowercase spelling Node does not produce, which stands in for any
    // operating system spelling that differs from ciao's: in each, the service recognizes its own address coming back from the network.
    const fieldCases: ["ipv6" | "globallyRoutableIpv6" | "uniqueLocalIpv6", string, number, string, string][] = [
      ["ipv6", "fe80::1:2:3:4", 2, "fe800000000000000001000200030004", "fe80::1:2:3:4"],
      ["ipv6", "fe80:0:0:0:1:2:3:4", 2, "fe800000000000000001000200030004", "fe80::1:2:3:4"],
      ["globallyRoutableIpv6", routableAddress, 0, "20010db812340000abcdef0123456789", routableAddress],
      ["globallyRoutableIpv6", "2001:db8:1234::abcd:ef01:2345:6789", 0, "20010db812340000abcdef0123456789", routableAddress],
      ["uniqueLocalIpv6", "fd12:3456:789a:0:1:2:3:4", 0, "fd123456789a00000001000200030004", "fd12:3456:789a:0:1:2:3:4"],
      ["uniqueLocalIpv6", "fd12:3456:789a::1:2:3:4", 0, "fd123456789a00000001000200030004", "fd12:3456:789a:0:1:2:3:4"],
    ];

    for (const [ field, spelling, scopeid, hex, canonical ] of fieldCases) {
      it(`should own its ${field} address a received AAAA record carries when the operating system spells it ${spelling}`, async () => {
        const manager = await managerReporting(spelling, scopeid);
        const service = new CiaoService(manager, { name: "Test Service", type: "http", port: 4711 });
        service.rebuildServiceRecords();

        assert.equal(manager.getInterface("eth0")?.[field], canonical);
        assert.equal(receivedAddress(hex), canonical);
        assert.equal(service.hasAddress(receivedAddress(hex)), true);
      });
    }

    it("should restrict to the interface holding an address given in another spelling", async () => {
      const service = new CiaoService(await managerReporting(routableAddress, 0), {
        name: "Test Service",
        type: "http",
        port: 4711,
        restrictedAddresses: ["2001:0DB8:1234:0:ABCD:EF01:2345:6789"],
      });
      service.rebuildServiceRecords();

      assert.equal(service.advertisesOnInterface("eth0"), true);
      assert.equal(service.aaaaRoutableRecord("eth0")?.ipAddress, routableAddress);
    });
  });

  describe("a zone in a restricted address (RFC 4007 section 11)", () => {
    // An operating system reporting en0's addresses after lo0 carrying en0's link-local address and utun0 carrying its global one, so a resolution that
    // ignores the zone selects another interface. en0's link-local address reports scope id 4 and its global address 0, as Node reports them.
    beforeEach(() => {
      mock.method(os, "networkInterfaces", () => ({
        lo0: [
          { address: "fe80::1", cidr: "fe80::1/64", family: "IPv6", internal: true, mac: "00:00:00:00:00:00", netmask: "ffff:ffff:ffff:ffff::", scopeid: 1 },
        ],
        utun0: [
          { address: "2001:db8::5", cidr: "2001:db8::5/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:02", netmask: "ffff:ffff:ffff:ffff::", scopeid: 0 },
        ],
        en0: [
          { address: "fe80::1", cidr: "fe80::1/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid: 4 },
          { address: "2001:db8::5", cidr: "2001:db8::5/64", family: "IPv6", internal: false, mac: "00:00:5e:00:53:01", netmask: "ffff:ffff:ffff:ffff::", scopeid: 0 },
        ],
      }));
    });

    afterEach(() => {
      mock.reset();
    });

    // A service restricted to the address, its records built from an interface map holding en0's addresses.
    function restrictedTo(address: string): CiaoService {
      const en0: NetworkInterface = { name: "en0", loopback: false, mac: "00:00:5e:00:53:01", ipv6: "fe80::1", globallyRoutableIpv6: "2001:db8::5" };
      const networkManager = { getInterfaceMap: () => new Map([[en0.name, en0]]) } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Test Service", type: "http", port: 4711, restrictedAddresses: [address] });

      service.rebuildServiceRecords();
      return service;
    }

    it("should select the interface a named zone names, in any spelling of the address", () => {
      const service = restrictedTo("FE80::1%en0");

      assert.equal(service.advertisesOnInterface("en0", true), true);
      assert.equal(service.advertisesOnInterface("lo0", true), false);
      assert.equal(service.aaaaRecord("en0")?.ipAddress, "fe80::1");
    });

    it("should select the interface whose link-local address reports a decimal zone's scope id, for its global address", () => {
      const service = restrictedTo("2001:db8::5%4");

      assert.equal(service.advertisesOnInterface("en0", true), true);
      assert.equal(service.advertisesOnInterface("utun0", true), false);
      assert.equal(service.aaaaRoutableRecord("en0")?.ipAddress, "2001:db8::5");
    });

    it("should leave an address with the zone 0 unconstrained, on the first interface reporting it", () => {
      assert.equal(restrictedTo("fe80::1%0").advertisesOnInterface("lo0", true), true);
      assert.equal(restrictedTo("fe80::1").advertisesOnInterface("lo0", true), true);
    });

    it("should refuse an address whose zone names an interface not carrying it", () => {
      assert.throws(() => restrictedTo("fe80::1%utun0"), /Could not restrict service to address fe80::1%utun0 as we could not resolve it to an interface name!/);
    });
  });

  describe("service names holding a dot or a backslash", () => {
    function serviceNamed(name: string, options: Partial<ServiceOptions> = {}): CiaoService {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      return new CiaoService(networkManager, { name: name, type: "hap", port: 4711, ...options });
    }

    // The name a buffer holding one name decodes to, and the raw labels it carries, read by their length bytes up to the root label.
    function encoded(name: string): { decoded: string, labels: string[] } {
      const coder = new DNSLabelCoder();
      const buffer = Buffer.alloc(coder.getNameLength(name));
      coder.initBuf(buffer);
      coder.encodeName(name, 0);

      const labels: string[] = [];
      for (let offset = 0; buffer[offset] !== 0; offset += 1 + buffer[offset]) {
        labels.push(buffer.toString("utf-8", offset + 1, offset + 1 + buffer[offset]));
      }

      const decoder = new DNSLabelCoder();
      decoder.initBuf(buffer);
      return { decoded: decoder.decodeName(0).data, labels: labels };
    }

    it("should escape the dot in its FQDN while the name and its change event stay raw", () => {
      const service = serviceNamed("Mr. Coffee");
      const names: string[] = [];
      service.on("name-change", name => names.push(name));

      assert.equal(service.getFQDN(), "Mr\\. Coffee._hap._tcp.local.");

      service.incrementName();
      service.informAboutNameUpdates();

      assert.deepEqual(names, ["Mr. Coffee (2)"]);
      assert.equal(service.getFQDN(), "Mr\\. Coffee (2)._hap._tcp.local.");
    });

    for (const [ name, hostname, labels ] of [
      ["Mr. Coffee", "Mr--Coffee.local.", ["Mr--Coffee", "local"]],
      ["Foo\\Bar", "Foo\\\\Bar.local.", ["Foo\\Bar", "local"]],
      ["Coffee\\", "Coffee\\\\.local.", ["Coffee\\", "local"]],
      ["My Service", "My-Service.local.", ["My-Service", "local"]],
    ] satisfies [string, string, string[]][]) {
      it(`should derive one hostname label from ${name}, the hostname ${hostname} round tripping through the coder`, () => {
        const service = serviceNamed(name);

        assert.equal(service.getHostname(), hostname);
        assert.deepEqual(encoded(hostname), { decoded: hostname, labels: labels });
      });
    }

    it("should take an explicit hostname as a domain name", () => {
      assert.equal(serviceNamed("Mr. Coffee", { hostname: "foo.bar" }).getHostname(), "foo.bar.local.");
    });

    /* A space becomes a dash in the hostname's own labels alone, and the domain is matched label by label, so a domain holding a space stays as the FQDN
     * spells it, an escaped dot in an own label is no separator, and a hostname carrying the domain in another spelling takes the domain's own.
     */
    for (const [ label, name, options, hostname, labels ] of [
      ["an explicit hostname carrying a domain that holds a space", "Test", { domain: "my domain", hostname: "my host.my domain" }, "my-host.my domain.",
        [ "my-host", "my domain" ]],
      ["a hostname derived under a domain that holds a space", "My Service", { domain: "my domain" }, "My-Service.my domain.", [ "My-Service", "my domain" ]],
      ["an explicit hostname of one label whose text ends with an escaped dot and the domain", "Test", { hostname: "foo\\.local" }, "foo\\.local.local.",
        [ "foo.local", "local" ]],
      ["an explicit hostname carrying the domain after an own label ending in an escaped dot", "Test", { hostname: "a\\..local" }, "a\\..local.",
        [ "a.", "local" ]],
      ["an explicit hostname carrying the domain in another spelling", "Test", { domain: "my\\x", hostname: "foo.my\\x" }, "foo.myx.", [ "foo", "myx" ]],
      ["an explicit hostname ending in a lone backslash, which quotes nothing", "Test", { hostname: "foo\\" }, "foo.local.", [ "foo", "local" ]],
      ["an explicit hostname whose own label ends in an escaped dot and a lone backslash", "Test", { hostname: "a\\.\\" }, "a\\..local.", [ "a.", "local" ]],
      ["an explicit hostname ending in an escaped dot", "Test", { hostname: "a\\." }, "a\\..local.", [ "a.", "local" ]],
      ["an explicit hostname that is the domain alone", "Test", { hostname: "local" }, "local.local.", [ "local", "local" ]],
      ["an explicit hostname whose last label alone is the domain's last", "Test", { domain: "my.domain", hostname: "a.foo.domain" }, "a.foo.domain.my.domain.",
        [ "a", "foo", "domain", "my", "domain" ]],
    ] satisfies [string, string, Partial<ServiceOptions>, string, string[]][]) {
      it(`should form the hostname by label for ${label}, round tripping it through the coder`, () => {
        assert.equal(serviceNamed(name, options).getHostname(), hostname);
        assert.deepEqual(encoded(hostname), { decoded: hostname, labels: labels });
      });
    }

    // A backslash before a character other than a dot or a backslash quotes nothing, so the label carries the character alone, as the decoder spells it.
    it("should hold an explicit hostname in the spelling the label coder decodes it to", () => {
      const hostname = serviceNamed("Test", { hostname: "foo\\bar.b\\.c" }).getHostname();

      assert.equal(hostname, "foobar.b\\.c.local.");
      assert.deepEqual(encoded(hostname), { decoded: hostname, labels: [ "foobar", "b.c", "local" ] });
    });

    // The domain is held in the spelling the label coder decodes, so a backslash before a letter is dropped as the wire drops it, and every name built
    // from the domain decodes from its own encoding unchanged.
    for (const [ label, domain, expected ] of [
      ["a backslash before a letter", "my\\x", [ "Test._hap._tcp.myx.", "_hap._tcp.myx.", "Test.myx." ]],
      ["an escaped dot ending its last label", "foo\\.", [ "Test._hap._tcp.foo\\..", "_hap._tcp.foo\\..", "Test.foo\\.." ]],
    ] satisfies [string, string, string[]][]) {
      it(`should spell the FQDN, the type PTR and the hostname under a domain holding ${label} the way the label coder decodes them`, () => {
        const service = serviceNamed("Test", { domain: domain });
        const names = [ service.getFQDN(), service.getTypePTR(), service.getHostname() ];

        assert.deepEqual(names, expected);
        assert.deepEqual(names.map(name => encoded(name).decoded), names);
      });
    }

    // A domain written absolute ends with the root label every name built from it appends anyway, and a backslash ending a domain quotes nothing and is
    // dropped, so each gives the names its plain form gives.
    for (const [ spelling, plain ] of [
      ["local.", "local"],
      ["my.domain.", "my.domain"],
      ["local\\", "local"],
    ]) {
      it(`should give the domain ${spelling} the FQDN, the type PTR and the hostname of the domain ${plain}`, () => {
        const names = (service: CiaoService): string[] => [ service.getFQDN(), service.getTypePTR(), service.getHostname() ];

        assert.deepEqual(names(serviceNamed("Test", { domain: spelling })), names(serviceNamed("Test", { domain: plain })));
      });
    }

    it("should answer to the lowercased name a packet carries for its dotted instance label", () => {
      const service = serviceNamed("Mr. Coffee");
      const buffer = Buffer.from([ 10, ...Buffer.from("Mr. Coffee"), 4, ...Buffer.from("_hap"), 4, ...Buffer.from("_tcp"), 5, ...Buffer.from("local"), 0 ]);
      const decoder = new DNSLabelCoder();
      decoder.initBuf(buffer);

      assert.equal(service.getLowerCasedFQDN(), dnsLowerCase(decoder.decodeName(0).data));
    });

    for (const [ label, name, options, message ] of [
      ["an instance label over 63 octets, dotted into shorter pieces", "a".repeat(32) + "." + "b".repeat(32), {}, /takes 65 octets as an instance label/],
      ["a 64-octet name, whose derived hostname label the instance check bounds too", "Living Room " + "x".repeat(52), {}, /takes 64 octets/],
      ["an FQDN over 255 octets in fewer than 255 characters", "Test", { domain: Array(4).fill("é".repeat(31)).join(".") }, /takes 268 octets on the wire/],
      ["a hostname label the name's number grows past 63 octets", "Test (2)", { hostname: "h".repeat(62) }, /The hostname '.*' holds a label of 66 octets/],
      ["a hostname label of 32 two-byte characters", "Test", { hostname: "é".repeat(32) }, /The hostname '.*' holds a label of 64 octets/],
      ["a hostname over 255 octets whose labels each fit", "Test", { hostname: [ ...Array(3).fill("h".repeat(63)), "h".repeat(56) ].join(".") },
        /The hostname '.*' takes 256 octets on the wire/],
      ["a hostname with an empty label", "Test", { hostname: "a..b" }, /The hostname 'a\.\.b\.local\.' holds a label of 0 octets/],
      ["a domain with an empty label ahead of the root", "Test", { domain: "local.." }, /The hostname 'Test\.local\.\.\.' holds a label of 0 octets/],
      ["a domain of a dot alone, one empty label", "Test", { domain: "." }, /The hostname 'Test\.\.\.' holds a label of 0 octets/],
      ["a domain with an empty label", "Test", { domain: "a..b" }, /The hostname 'Test\.a\.\.b\.' holds a label of 0 octets/],
      ["a domain label over 63 octets", "Test", { domain: "d".repeat(64) }, /The hostname '.*' holds a label of 64 octets/],
    ] satisfies [string, string, Partial<ServiceOptions>, RegExp][]) {
      it(`should reject ${label} with a sentence naming the octets`, () => {
        assert.throws(() => serviceNamed(name, options), message);
      });
    }

    it("should refuse an explicit hostname ending in the root label", () => {
      assert.throws(() => serviceNamed("Test", { hostname: "a." }), /hostname must not end with the root label!/);
    });

    // A label is measured in octets on the wire, so an escape counts nothing, and a label of 63 octets, the most a DNS label may hold, constructs.
    for (const [ label, hostname ] of [
      ["a hostname label of 63 octets", "h".repeat(63)],
      ["a hostname label of 61 octets written in 91 characters", "a\\.".repeat(30) + "a"],
    ]) {
      it(`should construct ${label}`, () => {
        assert.equal(serviceNamed("Test", { hostname: hostname }).getHostname(), hostname + ".local.");
      });
    }
  });

  /* A conflict rename, as the Prober asks for it, numbers the name and the hostname's last own label, and cuts either one first when the number would carry
   * it past the octets its DNS label or its DNS name may take (RFC 1035 2.3.4).
   */
  describe("a conflict rename", () => {
    // A service renamed once, with the name and hostname its change events report.
    function renamed(name: string, options: Partial<ServiceOptions> = {}): { hostname: string; name: string; service: CiaoService } {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: name, type: "hap", port: 4711, ...options });
      const reported = { hostname: "", name: "" };

      service.on("name-change", changed => {
        reported.name = changed;
      });
      service.on("hostname-change", changed => {
        reported.hostname = changed;
      });
      service.incrementName();
      service.informAboutNameUpdates();

      return { ...reported, service };
    }

    // Each name's octets, and the raw label of the hostname derived from it, are cut to leave room for the number within 63 octets, on a grapheme cluster,
    // so no character a reader sees is split.
    for (const [ label, name, expectedName, expectedLabel ] of [
      ["a 62-octet name", "a".repeat(62), "a".repeat(59) + " (2)", "a".repeat(59) + "-(2)"],
      ["a name ending in a two-byte character", "a".repeat(58) + "éé", "a".repeat(58) + " (2)", "a".repeat(58) + "-(2)"],
      ["a name ending in a four-byte character", "a".repeat(56) + "😀", "a".repeat(56) + " (2)", "a".repeat(56) + "-(2)"],
      ["a 62-octet dotted name", "a.".repeat(31), "a.".repeat(31).slice(0, 59) + " (2)", "a-".repeat(31).slice(0, 59) + "-(2)"],
      ["a name with a backslash at the cut", "a".repeat(58) + "\\bbb", "a".repeat(58) + "\\ (2)", "a".repeat(58) + "\\-(2)"],
      ["a name ending in a flag of two regional indicators", "a".repeat(55) + "\u{1F1E9}\u{1F1EA}", "a".repeat(55) + " (2)", "a".repeat(55) + "-(2)"],
      ["a name ending in a letter with a combining accent", "a".repeat(58) + "e\u0301x", "a".repeat(58) + " (2)", "a".repeat(58) + "-(2)"],
    ]) {
      it(`should shorten ${label} and its hostname label to fit the number in 63 octets`, () => {
        const result = renamed(name);
        const labels = splitLabels(result.service.getHostname());

        assert.equal(result.name, expectedName);
        assert.ok(Buffer.byteLength(result.name) <= 63);
        assert.deepEqual(labels, [ expectedLabel, "local", "" ]);
        assert.ok(Buffer.byteLength(labels[0]) <= 63);
        assert.equal(result.hostname, escapeLabel(expectedLabel));
        assert.equal(result.service.getFQDN(), escapeLabel(expectedName) + "._hap._tcp.local.");
      });
    }

    // A runtime without Intl.Segmenter cuts on a code point, which keeps a surrogate pair whole but can split a flag into its regional indicators.
    it("should cut on a code point where the runtime has no Intl.Segmenter", () => {
      const intl = Intl as unknown as { Segmenter?: typeof Intl.Segmenter };
      const segmenter = intl.Segmenter;

      intl.Segmenter = undefined;

      try {
        const result = renamed("a".repeat(55) + "\u{1F1E9}\u{1F1EA}");

        assert.equal(result.name, "a".repeat(55) + "\u{1F1E9} (2)");
        assert.equal(result.hostname, "a".repeat(55) + "\u{1F1E9}-(2)");
      } finally {
        intl.Segmenter = segmenter;
      }
    });

    // A runtime with no Intl global at all, such as a Node built without Intl, cuts on a code point too, so the guard reads the global before its Segmenter.
    it("should cut on a code point where the runtime has no Intl global", () => {
      const runtime = globalThis as { Intl?: unknown };
      const intl = runtime.Intl;

      delete runtime.Intl;

      try {
        assert.equal(renamed("a".repeat(55) + "\u{1F1E9}\u{1F1EA}").service.getFQDN(), "a".repeat(55) + "\u{1F1E9} (2)._hap._tcp.local.");
      } finally {
        runtime.Intl = intl;
      }
    });

    it("should number the last label of an explicit hostname", () => {
      const result = renamed("Test", { hostname: "host.sub" });

      assert.equal(result.service.getHostname(), "host.sub-(2).local.");
      assert.equal(result.hostname, "host.sub-(2)");
    });

    it("should number an explicit hostname whose own label ends in an escaped dot", () => {
      assert.equal(renamed("Test", { hostname: "a\\.\\" }).service.getHostname(), "a\\.-(2).local.");
    });

    // The hostname's other labels and its domain take 196 octets on the wire, so the 255 of the hostname bounds its last own label to 58, fewer than 63.
    it("should shorten an explicit hostname's last label to the octets its other labels and its domain leave the hostname", () => {
      const result = renamed("Test", { hostname: [ ...Array(3).fill("h".repeat(60)), "h".repeat(5), "x".repeat(56) ].join(".") });

      assert.deepEqual(splitLabels(result.service.getHostname()), [ ...Array(3).fill("h".repeat(60)), "h".repeat(5), "x".repeat(54) + "-(2)", "local", "" ]);
      assert.equal(wireLength(splitLabels(result.service.getHostname())), 255);
    });

    it("should number an explicit hostname's own label under a domain holding a backslash, cutting the domain off whole", () => {
      const result = renamed("Test", { domain: "my\\x", hostname: "foo" });

      assert.equal(result.service.getHostname(), "foo-(2).myx.");
      assert.equal(result.hostname, "foo-(2)");
    });

    it("should number the hostname's own label under a multi-label domain and report the hostname without the domain", () => {
      const result = renamed("Foo", { domain: "my.domain" });

      assert.equal(result.service.getHostname(), "Foo-(2).my.domain.");
      assert.equal(result.hostname, "Foo-(2)");
      assert.equal(result.service.getFQDN(), "Foo (2)._hap._tcp.my.domain.");
    });

    // A domain of three 60-octet labels leaves an instance label 60 octets within the 255 of the FQDN, fewer than the 63 a label may hold.
    it("should shorten the name to the octets a long custom domain leaves the FQDN", () => {
      const result = renamed("a".repeat(58), { domain: Array(3).fill("d".repeat(60)).join(".") });

      assert.equal(result.name, "a".repeat(56) + " (2)");
      assert.equal(wireLength(splitLabels(result.service.getFQDN())), 255);
      assert.equal(splitLabels(result.service.getHostname())[0], "a".repeat(58) + "-(2)");
    });

    it("should refuse a rename no prefix of the name fits, leaving the service unchanged", () => {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { domain: Array(4).fill("d".repeat(59)).join("."), name: "a", port: 4711, type: "http" });
      const before = [ service.getFQDN(), service.getHostname() ];

      assert.throws(() => service.incrementName(), /The service name 'a' has no prefix that fits with the number ' \(2\)'/);
      assert.deepEqual([ service.getFQDN(), service.getHostname() ], before);
    });

    it("should refuse at construction a persisted name the hostname's number carries past 63 octets, emitting no name-change", () => {
      const emit = mock.method(CiaoService.prototype, "emit");
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;

      try {
        assert.throws(() => new CiaoService(networkManager, { hostname: "h-(10)", name: "x".repeat(59) + " (9)", port: 4711, type: "hap" }),
          /takes 64 octets as an instance label/);
        assert.ok(!emit.mock.calls.map(call => String(call.arguments[0])).includes("name-change"));
      } finally {
        emit.mock.restore();
      }
    });
  });

  describe("a listener of a name event that throws", () => {
    afterEach(() => {
      mock.reset();
    });

    it("is logged, and the other name event is still emitted", () => {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, type: "http" });
      const warn = mock.method(console, "warn", () => undefined);
      const hostnames: string[] = [];

      service.on("name-change", () => {
        throw new Error("The app could not save the name.");
      });
      service.on("hostname-change", hostname => hostnames.push(hostname));
      service.incrementName();

      assert.doesNotThrow(() => service.informAboutNameUpdates());
      assert.equal(hostnames.length, 1);
      assert.equal(warn.mock.callCount(), 1);
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.match(warn.mock.calls[0].arguments[0], /A listener of the 'name-change' event threw an error: Error: The app could not save the name\./);
    });
  });

  describe("ServiceType", () => {
    // A service type holds letters, digits and hyphens (RFC 6335 5.1), and the IANA registry names HTTP's alternate port "http-alt".
    it("should spell the http-alt type as registered, so it is advertised under _http-alt._tcp", () => {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Test Service", port: 8080, type: ServiceType.HTTP_ALT });

      assert.equal(service.getTypePTR(), "_http-alt._tcp.local.");
    });
  });

  describe("destroy()", () => {
    const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;

    // A service asks its Responder to withdraw it, and this listener stands for one that finds nothing to withdraw.
    function makeWithdrawableService(): CiaoService {
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, type: "http" });

      service.on(InternalServiceEvent.UNPUBLISH, callback => callback());
      return service;
    }

    it("should resolve when called again on a destroyed service, with the first call's Promise", async () => {
      const service = makeWithdrawableService();
      const first = service.destroy();

      // A second call while the first is in progress, and a third once it is done.
      assert.equal(service.destroy(), first);
      assert.equal(await first, undefined);
      assert.equal(await service.destroy(), undefined);
      assert.equal(service.isDestroyed(), true);
    });

    it("should still refuse end(), advertise() and updateTxt() on a destroyed service", async () => {
      const service = makeWithdrawableService();

      await service.destroy();

      assert.throws(() => service.end(), /Cannot end destroyed service!/);
      assert.throws(() => service.advertise(), /Cannot publish destroyed service!/);
      assert.throws(() => service.updateTxt({ a: "1" }), /Cannot update destroyed service!/);
    });

    it("should leave the service usable, and destroyable again, when the end() it runs fails", async () => {
      const service = makeWithdrawableService();
      const end = mock.method(service, "end");

      end.mock.mockImplementationOnce(async () => {
        throw new Error("The goodbye failed.");
      });

      await assert.rejects(service.destroy(), /The goodbye failed\./);
      assert.equal(service.isDestroyed(), false);

      assert.equal(await service.destroy(), undefined);
      assert.equal(end.mock.callCount(), 2);
      assert.equal(service.isDestroyed(), true);
    });
  });

  describe("a network update on an announced service", () => {
    afterEach(() => {
      mock.reset();
    });

    it("should report a republish that fails with a warning, and never end the process", () => {
      const exit = mock.method(process, "exit", (() => undefined) as never);
      const log = mock.method(console, "log", () => { /* swallow */ });
      const warn = mock.method(console, "warn", () => { /* swallow */ });
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, type: "http" });

      service.on(InternalServiceEvent.REPUBLISH, (callback: PublishCallback) => callback(new Error("The republish failed.")));
      service.serviceState = ServiceState.ANNOUNCED;
      service.handleNetworkInterfaceUpdate({ appeared: ["en1"], gained: [], lost: [] });

      assert.equal(exit.mock.callCount(), 0);
      assert.equal(log.mock.callCount(), 0);
      assert.equal(warn.mock.calls[0].arguments.length, 1);
      assert.match(warn.mock.calls[0].arguments[0], /Failed to re-announce the service after a network change/);
    });
  });

  /* What a service asks of its Responder as the network of its host changes, by what it is restricted to and whether it publishes IPv6 addresses. The host holds the
   * interfaces a row gives by the time the service is told. A name to be verified is probed again (RFC 6762 8), and an address that went is announced away (8.4).
   */
  describe("a change of the network", () => {
    const eth0: NetworkInterface = {
      name: "eth0", loopback: false, mac: "00:00:5e:00:53:01", ipv4: "192.0.2.5", ipv6: "fe80::5", globallyRoutableIpv6: "2001:db8::5", uniqueLocalIpv6: "fd00::5",
    };
    const eth1: NetworkInterface = { name: "eth1", loopback: false, mac: "00:00:5e:00:53:02", ipv4: "198.51.100.5" };
    const at = (interfaceName: string, address: string): NetworkChange["gained"] => [{ address, interfaceName }];
    const nothing: NetworkChange = { appeared: [], gained: [], lost: [] };
    const appeared = { appeared: ["eth0"] };

    for (const [ asksFor, rows ] of [
      [ "to be published again", [
        [ "an interface that appeared", {}, [eth0], appeared ],
        [ "an interface that appeared and that it is restricted to", { restrictedAddresses: ["eth0"] }, [eth0], appeared ],
        [ "an interface that appeared with the address it is restricted to", { restrictedAddresses: ["192.0.2.5"] }, [eth0], appeared ],
        [ "an IPv4 address that came", {}, [eth0], { gained: at("eth0", "192.0.2.5"), lost: at("eth0", "192.0.2.4") } ],
        [ "a link-local IPv6 address that came", {}, [eth0], { gained: at("eth0", "fe80::5") } ],
        [ "a routable IPv6 address that came", {}, [eth0], { gained: at("eth0", "2001:db8::5") } ],
        [ "a unique local IPv6 address that came", {}, [eth0], { gained: at("eth0", "fd00::5") } ],
      ] ],
      [ "nothing", [
        [ "a change that brought and took nothing", {}, [eth0], {} ],
        [ "an interface that appeared and that it is not restricted to", { restrictedAddresses: ["eth1"] }, [ eth0, eth1 ], appeared ],
        [ "an interface it is restricted to an address of, which appeared with another", { restrictedAddresses: ["192.0.2.5"] }, [{ ...eth0, ipv4: "192.0.2.4" }],
          appeared ],
        [ "an address that came to an interface it is not restricted to", { restrictedAddresses: ["eth1"] }, [ eth0, eth1 ], { gained: at("eth0", "192.0.2.5") } ],
        [ "an address that came beside the one it is restricted to", { restrictedAddresses: ["192.0.2.5"] }, [eth0], { gained: at("eth0", "2001:db8::5") } ],
        [ "an IPv6 address that came, its IPv6 records off", { disabledIpv6: true }, [eth0], { gained: at("eth0", "2001:db8::5") } ],
        [ "an IPv6 address that went, its IPv6 records off", { disabledIpv6: true }, [eth0], { lost: at("eth0", "2001:db8::6") } ],
        [ "an address that went from an interface it is not restricted to", { restrictedAddresses: ["eth1"] }, [ eth0, eth1 ], { lost: at("eth0", "192.0.2.4") } ],
        [ "an address that went beside the one it is restricted to", { restrictedAddresses: ["192.0.2.5"] }, [eth0], { lost: at("eth0", "2001:db8::6") } ],
        [ "the address it is restricted to, which another took the place of", { restrictedAddresses: ["192.0.2.5"] }, [{ ...eth0, ipv4: "192.0.2.4" }],
          { gained: at("eth0", "192.0.2.4"), lost: at("eth0", "192.0.2.5") } ],
      ] ],
      [ "its records to be announced", [
        [ "an address that went", {}, [eth0], { lost: at("eth0", "2001:db8::6") } ],
        [ "an address that went from an interface it is restricted to", { restrictedAddresses: ["eth0"] }, [ eth0, eth1 ], { lost: at("eth0", "2001:db8::6") } ],
        [ "an address that went as an interface appeared that it is not restricted to", { restrictedAddresses: ["eth1"] }, [ eth0, eth1 ],
          { ...appeared, lost: at("eth1", "2001:db8::6") } ],
      ] ],
    ] satisfies [string, [string, Partial<ServiceOptions>, NetworkInterface[], Partial<NetworkChange>][]][]) {
      for (const [ what, options, interfaces, change ] of rows) {
        it("should have the service ask for " + asksFor + ": " + what, () => {
          // An address given to restrict a service is looked up on the host as the service is created.
          const resolveInterface = mock.method(NetworkManager, "resolveInterface", () => "eth0");
          const networkManager = { getInterfaceMap: () => new Map(interfaces.map(present => [ present.name, present ])) } as unknown as NetworkManager;
          const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, type: "http", ...options });
          const asked: string[] = [];

          resolveInterface.mock.restore();
          service.on(InternalServiceEvent.REPUBLISH, () => asked.push("to be published again"));
          service.on(InternalServiceEvent.RECORD_UPDATE, () => asked.push("its records to be announced"));
          service.serviceState = ServiceState.ANNOUNCED;
          service.handleNetworkInterfaceUpdate({ ...nothing, ...change });

          assert.deepEqual(asked, asksFor === "nothing" ? [] : [asksFor]);
          // The records follow the interfaces, whatever is asked for.
          assert.equal(service.getRecordsGeneration(), 1);
        });
      }
    }

    // The records of a service that is being probed are announced once the probe is over, so nothing needs to be announced of them before.
    for (const [ state, asked ] of [ [ ServiceState.PROBING, 0 ], [ ServiceState.ANNOUNCING, 1 ] ] satisfies [ServiceState, number][]) {
      it("should have a service that is " + state + " ask to be published again as an announced one does, and " + (asked ? "" : "not ")
        + "to announce its records", () => {
        const networkManager = { getInterfaceMap: () => new Map([[ "eth0", eth0 ]]) } as unknown as NetworkManager;
        const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, type: "http" });
        const [ republish, update ] = [ mock.fn(), mock.fn() ];

        service.on(InternalServiceEvent.REPUBLISH, republish);
        service.on(InternalServiceEvent.RECORD_UPDATE, update);
        service.serviceState = state;
        service.handleNetworkInterfaceUpdate({ ...nothing, ...appeared });
        assert.deepEqual([ republish, update ].map(spy => spy.mock.callCount()), [ 1, 0 ]);
        service.handleNetworkInterfaceUpdate({ ...nothing, lost: at("eth0", "2001:db8::6") });
        assert.deepEqual([ republish, update ].map(spy => spy.mock.callCount()), [ 1, asked ]);
      });
    }
  });

  describe("TXT values", () => {
    const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;

    it("should advertise a Buffer value byte for byte", () => {
      // 0xff and 0xfe are no valid UTF-8, so turning the Buffer into text and back would replace each with the three bytes of U+FFFD.
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { raw: Buffer.from([ 0xff, 0x00, 0xfe ]) }, type: "http" });

      assert.deepEqual(service.getTXT(), [Buffer.from([ 0x72, 0x61, 0x77, 0x3d, 0xff, 0x00, 0xfe ])]);
    });

    it("should leave out a key whose value is undefined or null, and keep the others as text", () => {
      const service = new CiaoService(networkManager, {
        name: "Test Service",
        port: 4711,
        txt: { a: undefined, b: null, c: "", d: 0, e: false, f: true, g: "text" },
        type: "http",
      });

      assert.deepEqual(service.getTXT().map(entry => entry.toString()), [ "c=", "d=0", "e=false", "f=true", "g=text" ]);

      service.updateTxt({ a: undefined, g: "next" });
      assert.deepEqual(service.getTXT().map(entry => entry.toString()), ["g=next"]);
    });

    it("should measure a Buffer value by its bytes against the 255 octets of an entry", () => {
      assert.throws(() => new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { raw: Buffer.alloc(252, 0xff) }, type: "http" }),
        /The txt entry 'raw' takes 256 octets/);
    });
  });

  describe("updateTxt()", () => {
    // The states in which the service tells its Responder of a changed set. In every other one its next announcement carries the set.
    const toldIn: ServiceState[] = [ ServiceState.ANNOUNCING, ServiceState.ANNOUNCED ];

    afterEach(() => {
      mock.reset();
    });

    // A service in the state given, with "a" at 1, and the spy that hears of each update.
    function serviceIn(state: ServiceState): { service: CiaoService; told: Mock<() => void> } {
      const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { a: "1" }, type: "http" });
      const told = mock.fn();

      service.on(InternalServiceEvent.RECORD_UPDATE, told);
      service.serviceState = state;
      return { service, told };
    }

    for (const state of Object.values(ServiceState)) {
      it(`should replace the set of a service that is ${state}, ${toldIn.includes(state) ? "tell" : "not tell"} the Responder, and arm no timer`, () => {
        const clock = new FakeClock();
        const { service, told } = serviceIn(state);

        service.updateTxt({ a: "2" });
        assert.deepEqual(service.getTXT().map(entry => entry.toString()), ["a=2"]);
        assert.deepEqual(told.mock.calls.map(call => call.arguments), toldIn.includes(state) ? [[]] : []);
        assert.equal(clock.timerCount, 0);
      });
    }

    it("should tell the Responder of a set that is not announced yet, and of no silent call and no announced set", () => {
      const { service, told } = serviceIn(ServiceState.ANNOUNCED);

      service.updateTxt({ a: "2" }, true);
      assert.equal(told.mock.callCount(), 0);

      // The silent call left the set unannounced, so this one tells of it.
      service.updateTxt({ a: "2" });
      assert.equal(told.mock.callCount(), 1);

      // As the first packet of an announcing step does.
      service.txtUnannounced = false;
      service.updateTxt({ a: "2" });
      assert.equal(told.mock.callCount(), 1);
    });
  });

  describe("a TXT entry longer than 255 octets", () => {
    const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;

    it("should refuse the service at creation, naming the key", () => {
      assert.throws(() => new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { ok: "fine", big: "x".repeat(252) }, type: "http" }),
        /The txt entry 'big' takes 256 octets as 'key=value', more than the 255 a TXT entry may hold\./);
    });

    it("should count octets, so a multi-byte value is measured by its bytes", () => {
      // "k=" and 127 two-byte characters take 256 octets, in 129 characters.
      assert.throws(() => new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { k: "\u00e9".repeat(127) }, type: "http" }), /takes 256 octets/);
    });

    it("should accept an entry of exactly 255 octets", () => {
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { big: "x".repeat(251) }, type: "http" });

      assert.equal(service.getTXT()[0].length, 255);
    });

    it("should refuse updateTxt() and leave the txt as it was", () => {
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { a: "1" }, type: "http" });

      assert.throws(() => service.updateTxt({ a: "2", big: "x".repeat(300) }), /The txt entry 'big' takes 304 octets/);
      assert.deepEqual(service.getTXT().map(entry => entry.toString()), ["a=1"]);
    });
  });

  describe("a TXT set larger than 8192 octets", () => {
    const networkManager = { getInterfaceMap: () => new Map() } as unknown as NetworkManager;
    // Entries that together take the number of octets given, the octet for each one's length included. Each full entry takes 256.
    const txtOf = (octets: number): ServiceTxt => Object.fromEntries(Array.from({ length: Math.ceil(octets / 256) }, (_, index) =>
      [ "key" + String(index).padStart(2, "0"), "x".repeat(Math.min(256, octets - index * 256) - 7) ]));

    it("should be refused at creation, and one of exactly that size accepted", () => {
      assert.throws(() => new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { ...txtOf(8192), k: "" }, type: "http" }),
        /The txt takes 8195 octets, more than the 8192 a TXT record may take to reach every host\./);

      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: txtOf(8192), type: "http" });

      assert.equal(service.getTXT().reduce((sum, entry) => sum + 1 + entry.length, 0), 8192);
    });

    it("should be refused by updateTxt(), which leaves the txt as it was and tells the Responder of nothing", () => {
      const service = new CiaoService(networkManager, { name: "Test Service", port: 4711, txt: { a: "1" }, type: "http" });
      const told = mock.fn();

      service.on(InternalServiceEvent.RECORD_UPDATE, told);
      service.serviceState = ServiceState.ANNOUNCED;

      assert.throws(() => service.updateTxt(txtOf(8200)), /The txt takes 8200 octets/);
      assert.deepEqual(service.getTXT().map(entry => entry.toString()), ["a=1"]);
      assert.equal(told.mock.callCount(), 0);
    });

    // RFC 6762 17: 9000 octets, 48 of them the headers of an IPv6 packet, are the most a packet may take.
    it("should leave a set of that size room in a packet of its own and in a probe that carries it beside the SRV record alone, with every name at its longest", () => {
      const domain = Array(3).fill("d".repeat(59)).join(".");
      const service = new CiaoService(networkManager, {
        domain, hostname: "h".repeat(9) + "." + "h".repeat(63), name: "n".repeat(63), port: 4711, txt: txtOf(8192), type: "hap",
      });

      service.rebuildServiceRecords();
      assert.deepEqual([ service.getFQDN(), service.getHostname() ].map(name => wireLength(splitLabels(name))), [ 255, 255 ]);

      const [ announcement, ...others ] = DNSPacket.createDNSResponsePacketsFromRRSet({ additionals: [service.serviceNSECRecord()], answers: [service.txtRecord()] });
      const probe = DNSPacket.createDNSQueryPacket({
        authorities: [ service.srvRecord(), service.txtRecord() ], questions: [new Question(service.getFQDN(), QType.ANY, true)],
      }, 9000 - 48);

      assert.deepEqual(others, []);
      assert.ok(announcement.encode().length <= 9000 - 48);
      assert.ok(probe.encode().length <= 9000 - 48);
    });
  });
});
