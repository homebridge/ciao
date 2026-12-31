# Change Log

All notable changes to `@homebridge/ciao` will be documented in this file. This project tries to adhere to [Semantic Versioning](http://semver.org/).

## v1.4.3 (Pending Release)

### Changes

- fix(mdns): receive direct IPv4 questions with loopback on Linux (#89) (@dannysteenman)
- chore: require Node.js 22.20 or later; `getResponder()` throws on anything older, and names the floor
- refactor: write each exported enum as a constant object; a member named as a type needs `typeof ServiceEvent.NAME_CHANGED` or the set's name, `ServiceEvent`
- refactor: a variable that starts from one member of `ServiceType`, `ServiceEvent` or `Protocol` takes that member alone; name the set as its type, as in `let type: ServiceType = ServiceType.HAP`
- chore: publish declarations that need TypeScript 5.0 or later
- refactor: remove `updateName()`, `hasAdvertisementIntent()` and `hasAddress()` from `CiaoService`, which were marked private; to rename a service, create one under the new name
- chore: remove code that nothing in ciao reads from `lib/coder`, `lib/responder`, `lib/util`, `lib/MDNSServer.js` and `lib/NetworkManager.js`, which a program could reach only by importing a compiled file by its path
- chore: drop the source-map-support, tslib and fast-deep-equal dependencies; ciao no longer turns on source maps for the whole process
- chore: pin debug to exactly 4.4.3
- fix: announce a changed TXT set three times over three seconds, as RFC 6762 8.4 has it
- fix: announce nothing for an `updateTxt()` with the set a service already holds
- fix: hold the announcements of `updateTxt()` to ten a minute for each service
- fix: refuse a TXT set of more than 8192 octets in `createService()` and `updateTxt()`
- fix: advertise a TXT set of up to 8192 octets, in as many packets as it needs
- fix: resolve `advertise()` only once a packet has left on a network; without one it stays pending and is tried again every 2 seconds
- fix: reject `shutdown()` when a goodbye met a fault and reached no network, so a caller needs a catch
- fix: settle every send, so `advertise()`, `end()`, `destroy()` and `shutdown()` never hang
- fix: keep running when a malformed packet arrives, the host's interfaces cannot be read or a socket cannot be opened
- fix: open again a socket that could not be opened, and probe and announce its services once it is
- fix: probe all services of a responder together, so the last of many is advertised within about a second
- fix: don't let one accessory that another host keeps from a name hold up all the others
- fix: advertise a service under the name and the hostname it is given, a number at the end included
- fix: rename only the name another device holds; `name-change` and `hostname-change` each tell of their own name alone, so to keep a hostname across restarts, save it and pass it as `hostname`
- fix: don't rename an accessory for one stray answer; a name is given up at the second response that claims it
- fix: don't take a TXT record that differs from ours for a claim on a service's name
- fix: don't rename an accessory for ciao's own packets heard on another interface, or for its records sent back by a repeater
- fix: say goodbye for a service that is being probed again when it ends, and only for the names it still holds
- fix: take a name of 255 octets, as RFC 6762 Appendix C has it
- fix: probe again after a change of the network only the services whose interface or address is new, and announce an address that went away without a probe
- fix: probe and announce every service again after the host has slept
- fix: open new sockets for an interface that was made again under its name, as a container's or a VPN's is
- fix: notice on Linux a link that drops and comes back between two checks
- fix: with an `interface` address no interface holds yet, open the loopback alone and serve the interface once it holds the address
- fix: answer a question sent straight to any IPv4 address of the host on Linux, on hosts with any number of interfaces and after a change of the network; another mDNS program on the same host that asks for unicast answers now finds a device by the multicast answer to its next question
- fix: answer on Linux a question sent straight to an interface's link-local IPv6 address
- fix: on a Linux host with several networks, answer a question once, from the interface whose network holds the asker; a device whose address falls in the network of another interface is answered there and no longer on its own link
- fix: ignore on Linux a response sent straight to the host from an address on none of its networks
- fix: join the group and send on each interface's own IPv6 socket on Windows
- fix: pass over a line of the table of neighbors that names no interface of the host, on OpenBSD and SunOS
- fix: size the answer to a query from a port other than 5353 by the payload size it states, and answer it at once
- fix: give each answer once within a query, and answer a query sent in several packets at its eighth packet
- fix: read no packet of more than 9000 octets, and keep the records of a damaged response that stand ahead of the damage
- perf: look up the ending a name shares with the names written ahead of it
- note: a service restricted to one interface waits, with `advertise()` pending and one warning, while `interface` waits for an address on another
- note: HAP-NodeJS with a `bind` address no interface has still fails to publish, as `createService()` throws
- docs: say in the README how to silence the debug output of a beta version, `DEBUG=-ciao:*`
- chore: name bwp91, HJD and NorthernMan54 as contributors
- refactor: load the source as ES modules under Node.js
- test: run the tests on Node's own runner, without jest
- chore: pin every development dependency to an exact version
- ci: test pull requests on macOS and Windows as well as on Linux
- ci(release): publish only from a run whose own tests passed

## v1.4.2 (2026-12-05)

### Changes

- chore(deps): dependency updates
- docs: regenerate typedoc docs for release

## v1.4.1 (2026-11-27)

### Changes

- fix: reject a TXT entry longer than 255 bytes
- fix: don't crash when a service's records are too big for one packet
- fix: stop a cancelled announcement sending again after the goodbye
- fix: keep a service type listed while another service of that type is announced
- fix: handle a conflict or an advertise() that arrives during a TTL correction
- fix: keep checking the network interfaces after a check fails
- fix: ignore shutdown() on a responder that is already shut down
- fix: stop the timer of a truncated query that was given up on
- fix: let destroy() be called again on a destroyed service
- fix: spell the http-alt service type with a dash
- fix: don't take a goodbye record for a name conflict while probing
- fix: keep Buffer TXT values as raw bytes and leave out undefined or null ones
- perf: match a known answer whatever its letter case
- perf: stop the send timeout once the packet is sent
- refactor: remove the unreachable process.exit calls
- chore: stop publishing the test helper
- refactor: remove commented-out code from CiaoService
- refactor: remove commented-out code from Announcer
- refactor: remove commented-out code from Responder
- refactor: remove commented-out code from Prober
- refactor: remove commented-out code from QueuedResponse
- refactor: remove commented-out code from MDNSServer
- refactor: drop the Node 18 numeric address family checks
- refactor: type the announcer and prober rejection reasons as unknown
- refactor: type ResourceRecord.clone without a ts-expect-error
- refactor: type caught errors as unknown
- docs(readme): fix typing mistakes
- docs: say the server binds IPv4 and IPv6 sockets
- chore: drop paths that don't exist from the files list and the jest config
- chore: declare the same Node.js versions as HAP-NodeJS
- fix: fall back to the default packet size when CIAO_UPS is not a number
- test: cover delayed and merged responses, query handling and type names
- fix: answer a truncated query whose next packet never arrives
- fix: warn once when a service keeps failing to probe or announce
- fix: send the periodic broadcast for every announced service type
- fix: log an error thrown by a name-change listener instead of crashing
- refactor: hold the truncated queries in a Map
- refactor: move Protocol to its own file so no module imports index.ts
- refactor: move the PromiseTimeout helper into the one test that uses it
- chore: drop package-lock.json from the files list, as npm never packs it
- docs: tell typedoc the internal PacketHandler type is left out on purpose
- docs: fix paths in the Copilot instructions that point at nothing
- ci: keep the npm publish token to the publish job, stay on npm 11 and pass refs as env
- ci: pin the third-party actions to a commit
- build: stop publishing the 36 declaration map files, which point at sources that are not published
- chore: drop the stale maintainers field from package.json
- ci: name the labeler job labeler, not stale
- ci: fix the labeler comment that says alpha pull requests get the beta label
- fix: don't crash when a timed-out truncated query is answered on an interface that has gone
- fix: start the failed-advertising count over when end() withdraws the advertisement
- fix: stop the truncated queries still waiting when the responder shuts down
- chore(deps): dependency updates

## v1.4.0 (2026-11-01)

### Changes

- ci: rename the pr-labeler caller job from stale to label
- ci: update github actions to their latest versions
- fix: don't list AAAA in the address NSEC record when IPv6 is disabled (#79) (@ESchouten)
- fix: keep a connected Wi-Fi interface on macOS 15 and later (#78) (@ESchouten)
- fix: close every socket when the responder is shut down before it has finished binding
- fix: find VLAN, macvlan and veth interfaces on linux, which ip lists with an @ suffix
- fix: let services of different types share a name instead of renaming one to (2) (#20)
- chore(deps): dependency updates
- fix: IPv6 advertising for restricted services, multicast joins and own packets (#81) (@roidayan1)
- fix: don't take a service's own empty TXT record for a conflict
- fix: enforce DNS name limits when decoding received names (#83)
- ci: fail pull requests that target latest instead of the beta branch
- fix: drop packets on an interface that has lost its IPv4 address, instead of crashing
- fix: bind a socket for an address that arrives after start-up, so the interface isn't left dark
- fix: recognise the loopback interface present at start-up, not only one added later
- refactor: return the interface list with the loopback added, not the platform helper's promise
- fix: log a delayed response that fails to send, instead of throwing out of its timer
- refactor: break the load-time import cycle between CiaoService and the Responder
- fix: keep other services advertising when a probe is cancelled, destroyed, or fails (@hjdhjd)
- fix: complete the responder shutdown, pending announcements included, when a goodbye fails (@hjdhjd)
- fix: ignore probe sends that complete after their attempt ends (@hjdhjd)
- fix: stop announcement retries once a newer advertisement takes over (@hjdhjd)
- fix: format IPv6 addresses per RFC 5952 (@hjdhjd)
- fix: normalize the tiebreak comparator's sign (@hjdhjd)
- fix: add the interpreter line to the conformance test helper (@hjdhjd)
- refactor: define each error code once (@hjdhjd)
- refactor: honor an explicit zero TTL in record constructors (@hjdhjd)
- refactor: remove the disabled per-interface record update (@hjdhjd)
- refactor: derive loopback interfaces from the current interface map (@hjdhjd)
- fix: advance past each received record by its declared rdata length (@hjdhjd)
- fix: write OPT record header fields with the record header (@hjdhjd)
- fix: stop answering CNAME questions with address records (@hjdhjd)
- fix: answer questions for types ciao doesn't hold with an NSEC record (RFC 6762 6.1) (@hjdhjd)
- fix: tie each address family's socket to that family's address (@hjdhjd)
- chore: target ES2024 and require Node 22 or later (@hjdhjd)
- fix: keep a dot inside a service name as part of one label (@hjdhjd)
- fix: replace dots like spaces when deriving a hostname from a service name (@hjdhjd)
- fix: shorten renamed service names and hostnames on whole characters to fit DNS limits (@hjdhjd)
- fix: spell the service domain the way the label coder decodes it (@hjdhjd)
- fix: append the domain to a hostname by label, dashing spaces only in its own labels (@hjdhjd)
- fix: enforce DNS label and name limits on hostnames (@hjdhjd)
- fix: read hostnames and domains ending in a backslash by one rule (@hjdhjd)
- fix: format IPv4-mapped and zone-qualified IPv6 addresses consistently (@hjdhjd)

## v1.3.12 (2026-08-15)

### Changes

- fix: send the missing-address bind warning to debug instead of the console (#72)
- chore(deps): dependency updates

## v1.3.11 (2026-08-13)

### Changes

- fix: stop advertising a service under another service's name
- fix: don't crash the process when a probe query can't be built
- fix: unref the txt debounce timer so it can't delay shutdown
- fix: split a known-answer list across packets instead of looping forever
- chore(lint): migrate to eslint 10 flat config
- chore(deps): dependency updates
- fix: send the probe and announce retry chatter to debug instead of the console (#72)
- fix: let an empty DEBUG decline a prerelease build's automatic debug output (#72)
- fix: read DEBUG before the debug package erases an empty one (#72)
- fix: cancel queued advertisement after service destruction (#73)

## v1.3.10 (2026-07-08)

### Changes

- chore: dependency updates
- fix: add cmd property to mocked ExecException in NetworkManager tests
- docs: regenerate typedoc docs for release
- chore: update `actions/checkout` to `v7`
- chore: added `deprecate-past-pre-releases` workflow

## v1.3.9 (2026-05-25)

### Changes

- chore: dependency updates
- fix: accumulate per-packet results in sendQueryBroadcast
- fix: report interface name in sendResponse error messages
- fix: track newly added loopback interfaces in loopback map
- fix: drop stray boolean argument from send-failure log calls
- fix: handle rejection from sendResponseBroadcast in record update path
- fix: size NSEC bitmaps to fit rrtypes at byte boundaries
- fix: correct sign on local-compression pointer offset
- refactor: drop redundant assertion in formatMappedIPv4Address
- refactor: replace deprecated String#substr with slice
- perf: use Date.now() instead of new Date().getTime()
- perf: use Buffer.compare for TXT and OPT data equality checks
- refactor: collapse identical NSEC name encoding branches
- docs: clarify advertiseIpv6 default in MDNSServerOptions
- fix: unref TruncatedQuery timer so stalled handshakes don't pin event loop
- fix: convert synchronous send throw to rejected SendResult in Announcer
- fix: skip address-less interfaces instead of aborting enumeration
- chore(ci): bump release workflow action versions
- docs: fix typo in handleQuery JSDoc comment

## v1.3.8 (2026-05-04)

- chore: dependency updates
- fix: handle orphaned rejections in advertise retry and goodbye paths
- docs: regenerate typedoc docs for release

## v1.3.7 (2026-04-26)

- chore: dependency updates
- fix: MDNSServer sentPackets memory leak (@gkaindl)
- fix: add windowsHide to all child_process.exec calls (@Spaztazim)
- fix: gracefully handle sends on closed server during shutdown (@shields)
- fix: handle IPv4 address transitions gracefully on dynamic networks (@henryclawdius)
- fix: replace ip neigh show with ip -o link show in getLinuxNetworkInterfaces (@NorthernMan54)
- docs: regenerate typedoc docs for release
- docs: add dependencies section to readme file (@NorthernMan54)

## v1.3.6 (2026-03-29)

- Add compliance review note for RFC 6762 and RFC 6763 (@NorthernMan54)
- dependency updates
- rebuild docs after `typedoc` update

## v1.3.5 (2026-02-07)

- dependency updates
- update release script for oidc releases
- add `package-lock.json` to npm package

## v1.3.4 (2025-07-23)

### Changed

- Dependency updates

## v1.3.3 (2025-06-15)

### Changed

- Removed engines - node to simplify future maintenance

## v1.3.2 (2025-06-08)

### Changed

- Update dependencies

## v1.3.1 (2024-08-07)

### Changed

- Add support for node 22 in `engines`
- Updated dependencies + fix lint

## v1.3.0 (2024-07-08)

### Added

- Add support for publishing on IPv6 networks (#19) (@adriancable)
- Add support for IPv4-mapped IPv6 addresses (#43) (@donavanbecker & @hjdhjd)

### Changed

- update dependencies
- update dependencies, fix typedoc (#44)
- update changelog, fix lint
- Fix: minor housekeeping. (#48) (@@hjdhjd)

## v1.2.0 (2024-04-10)

### Changed

- added `CHANGELOG.md`
- update `README` with hb logo and formatting
- update dependencies
- spelling and grammar in code comments
- add alpha releases
- updated eslint rule
- update to match renamed `latest` branch
- regenerate docs
- update doc links in README
