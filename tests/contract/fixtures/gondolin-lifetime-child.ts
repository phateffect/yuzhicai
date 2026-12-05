import { VM } from "@earendil-works/gondolin";

const vm = await VM.create({
  sandbox: {
    imagePath: process.env.YZC_GONDOLIN_TEMPLATE ?? "alpine-base:latest",
    vmm: "qemu",
  },
  tmpfs: {},
  sessionLabel: "yzc-independent-lifetime-contract",
});
await vm.start();
console.log(vm.id);
setTimeout(() => process.exit(0), 5_000);
