#!/usr/bin/env node
process.env.BCT = "yes"; // set bonjour conformance testing env (used to enable debug output)

import http from "http";
import readline from "readline";
import type { ServiceOptions } from "./index.ts";
import ciao, { ServiceType } from "./index.ts";
import { removeTLD } from "./util/domain-formatter.ts";
import { errorMessage } from "./util/errors.ts";

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: true,
});

// bct checks if the advertised service also has a tcp socket bound to
const server = http.createServer((req, res) => {
  res.writeHead(200,  "OK");
  res.end("Hello world!\n");
});
server.listen(8085);

const responder = ciao.getResponder();

const options: ServiceOptions = {
  name: "My Test Service",
  port: 8085,
  type: ServiceType.HTTP,
  txt: {
    "test": "key",
    "test2": "key2",
    "ver": 1,
  },
};
const service = responder.createService(options);

// Renames the service as any program can, by another that takes its place at the hostname it has when the name is told, which a conflict can have numbered. The other
// one is created ahead of the goodbye, so a name that is refused leaves the service as it was.
async function rename(name: string): Promise<void> {
  const renamed = responder.createService({ ...options, hostname: removeTLD(service.getHostname()), name });

  await service.destroy();
  await renamed.advertise();
}

// Asks the tester for the name, and asks again after one that could not be taken, so a name that is refused costs the tester no restart.
function askForName(): void {
  rl.question("What should the service name be changed to? [N to close]: ", answer => {
    if (!answer || answer.toLowerCase() === "n") {
      rl.close();
    } else {
      rename(answer).catch(error => {
        console.error("The service was not renamed: " + errorMessage(error));
        askForName();
      });
    }
  });
}

server.on("listening", () => {
  service.advertise().then(askForName);
});

const exitHandler = (signal: number): void => {
  rl.close();

  // The exit code tells of the signal whether or not the goodbye went out.
  responder.shutdown().catch(error => {
    console.error("The shutdown failed, so other hosts may hold the service until its records expire: " + errorMessage(error));
  }).then(() => {
    process.exit(128 + signal);
  });
};
process.on("SIGINT", exitHandler.bind(undefined, 2));
process.on("SIGTERM", exitHandler.bind(undefined, 15));
