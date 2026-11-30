import { readFileSync, writeFileSync } from 'node:fs'

const P = 'contracts/simplex/SimplexNamePolicy.sol'
const CONDITION =
  '!_names[labelhash].community &&\n                !registrar.available(uint256(labelhash))'
const SKIP = 'emit ReservedNameSkipped(names[i]);\n                continue;'

export const mutants = [
  [CONDITION, 'false'],
  [CONDITION, '!registrar.available(uint256(labelhash))'],
  [CONDITION, '!_names[labelhash].community'],
  [CONDITION, '!_names[labelhash].community &&\n                registrar.nameExpires(uint256(labelhash)) > block.timestamp'],
  [SKIP, 'emit ReservedNameSkipped(names[i]);'],
  [SKIP, 'continue;'],
  [SKIP, 'emit ReservedNameSkipped(names[i]);\n                return;'],
]

const index = Number(process.argv[2])
const [from, to] = mutants[index]
const source = readFileSync(P, 'utf8')
const matches = source.split(from).length - 1
if (matches !== 1) throw new Error(`mutant ${index}: ${matches} matches`)
writeFileSync(P, source.replace(from, to))
console.log(`mutant ${index}:\n- ${from}\n+ ${to}`)
