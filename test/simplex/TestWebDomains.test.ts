import hre from 'hardhat'
import {
  encodeFunctionData,
  getAddress,
  namehash,
  toHex,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { describe, expect, it } from 'vitest'

import { DAY } from '../fixtures/constants.js'
import {
  deployBehindProxy,
  storageLayout,
  type StorageMember,
} from './fixtures/namesV2.js'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const [
  adminClient,
  guardianClient,
  registrarClient,
  aliceClient,
  bobClient,
  simplexOracleClient,
  fluxOracleClient,
  nameKeyClient,
] = await connection.viem.getWalletClients()
const admin = adminClient.account
const guardian = guardianClient.account
const registrar = registrarClient.account
const alice = aliceClient.account
const bob = bobClient.account
const nameKey = nameKeyClient.account
const oracleClients = [simplexOracleClient, fluxOracleClient] as const

const YEAR = 365n * DAY
const HOUR = 60n * 60n
const PERIOD = 7n * DAY
const ETH_USD = 2000n * 10n ** 8n
const PRICE = (2n * 50n * 10n ** 18n * 10n ** 8n) / ETH_USD

const State = {
  Unregistered: 0,
  Pending: 1,
  Verified: 2,
  Unverified: 3,
  Expired: 4,
} as const
const Kind = {
  None: 0,
  Register: 1,
  Takeover: 2,
  SetLinks: 3,
  SetSubdomain: 4,
  RemoveSubdomain: 5,
  SetPeriod: 6,
  Transfer: 7,
} as const

const CONTACT = 'simplex.contact'
const links = (address: string) => [{ key: CONTACT, value: address }]

async function fixture() {
  const feed = await connection.viem.deployContract('DummyOracle', [ETH_USD])
  const priceOracle = await connection.viem.deployContract(
    'SimplexPriceOracle',
    [feed.address, 8, 5000n, []],
  )
  const { contract: domains } = await deployBehindProxy(
    connection,
    'WebDomains',
    [],
    admin.address,
    [
      admin.address,
      guardian.address,
      priceOracle.address,
      [simplexOracleClient.account.address, fluxOracleClient.account.address],
    ],
  )
  await confirmAll(domains)
  return { domains, feed, priceOracle }
}
const load = () => connection.networkHelpers.loadFixture(fixture)
type Domains = Awaited<ReturnType<typeof fixture>>['domains']

const now = async () => BigInt(await connection.networkHelpers.time.latest())
const wait = (seconds: bigint) =>
  connection.networkHelpers.time.increase(seconds)

async function confirmAll(domains: Domains) {
  for (const oracle of oracleClients)
    await domains.write.confirmAll({ account: oracle.account })
}

async function sign(
  domains: Domains,
  oracle: (typeof oracleClients)[number],
  domain: string,
  token: Hex,
  checkedAt: bigint,
) {
  return oracle.signTypedData({
    account: oracle.account,
    domain: {
      name: 'WebDomains',
      version: '1',
      chainId: await publicClient.getChainId(),
      verifyingContract: domains.address,
    },
    types: {
      Confirmation: [
        { name: 'domain', type: 'string' },
        { name: 'token', type: 'bytes32' },
        { name: 'checkedAt', type: 'uint64' },
      ],
    },
    primaryType: 'Confirmation',
    message: { domain, token, checkedAt },
  })
}

async function confirmations(domains: Domains, domain: string, token: Hex) {
  const checkedAt = await now()
  return [
    {
      checkedAt,
      signature: await sign(
        domains,
        oracleClients[0],
        domain,
        token,
        checkedAt,
      ),
    },
    {
      checkedAt,
      signature: await sign(
        domains,
        oracleClients[1],
        domain,
        token,
        checkedAt,
      ),
    },
  ] as const
}

const random = (n: number) => toHex(n, { size: 32 })

async function register(
  domains: Domains,
  domain: string,
  account: Address,
  address = 'https://smp.example/a#/?v=1',
  period = PERIOD,
) {
  const token = await domains.read.tokenOf([domain, account, random(1)])
  await domains.write.register(
    [
      domain,
      random(1),
      period,
      links(address),
      await confirmations(domains, domain, token),
    ],
    { account, value: PRICE },
  )
  return token
}

async function registered(domains: Domains, domain: string, account: Address) {
  const token = await register(domains, domain, account)
  await wait(DAY)
  await confirmAll(domains)
  return token
}

const info = (domains: Domains, domain: string) =>
  domains.read.info([namehash(domain)])

describe('WebDomains', () => {
  describe('registration', () => {
    it('is resolved after 24 hours, confirmed by both oracles', async () => {
      const { domains } = await load()
      const token = await register(domains, 'acme.com', alice.address)

      const pending = await info(domains, 'acme.com')
      expect(pending.state).toBe(State.Pending)
      expect(pending.pending.kind).toBe(Kind.Register)
      expect(pending.pending.token).toBe(token)
      expect(await domains.read.text([namehash('acme.com'), CONTACT])).toBe('')

      await wait(DAY)
      await confirmAll(domains)
      const done = await info(domains, 'acme.com')
      expect(done.state).toBe(State.Verified)
      expect(done.owner).toBe(getAddress(alice.address))
      expect(done.token).toBe(token)
      expect(done.period).toBe(PERIOD)
      expect(await domains.read.text([namehash('acme.com'), CONTACT])).toBe(
        'https://smp.example/a#/?v=1',
      )
    })

    it('refuses a confirmation by another key, a stale one, and one of another token', async () => {
      const { domains } = await load()
      const token = await domains.read.tokenOf([
        'acme.com',
        alice.address,
        random(1),
      ])
      const good = await confirmations(domains, 'acme.com', token)
      const register = (c: typeof good) =>
        domains.write.register(['acme.com', random(1), PERIOD, [], c], {
          account: alice,
          value: PRICE,
        })

      const otherKey = await sign(
        domains,
        oracleClients[0],
        'acme.com',
        token,
        good[1].checkedAt,
      )
      await expect(
        register([good[0], { ...good[1], signature: otherKey }]),
      ).toBeRevertedWithCustomError('InvalidConfirmation')

      const otherToken = await confirmations(domains, 'acme.com', zeroHash)
      await expect(
        register([otherToken[0], good[1]]),
      ).toBeRevertedWithCustomError('InvalidConfirmation')

      await wait(HOUR + 1n)
      await expect(register(good)).toBeRevertedWithCustomError(
        'InvalidConfirmation',
      )
    })

    it('accepts registrable names only by their form', async () => {
      const { domains } = await load()
      expect(await domains.read.nodeOf(['acme.co.uk'])).toBe(
        namehash('acme.co.uk'),
      )
      for (const name of ['acme.simplex', 'acme.testing', 'acme'])
        await expect(domains.read.nodeOf([name])).toBeRevertedWithCustomError(
          'InvalidDomain',
        )
      for (const name of [
        'Acme.com',
        'xn--80ak6aa92e.com',
        '-acme.com',
        'ac me.com',
        'acme..com',
      ])
        await expect(domains.read.nodeOf([name])).toBeRevertedWithCustomError(
          'InvalidLabel',
        )
    })

    it('ends without effect when an oracle withdraws, and the payment is refunded', async () => {
      const { domains } = await load()
      const token = await register(domains, 'acme.com', alice.address)
      await domains.write.withdraw([namehash('acme.com'), token], {
        account: fluxOracleClient.account,
      })
      expect((await info(domains, 'acme.com')).state).toBe(State.Unregistered)
      expect(await domains.read.refunds([alice.address])).toBe(PRICE)

      const before = await publicClient.getBalance({ address: alice.address })
      await domains.write.claimRefund({ account: alice })
      expect(
        await publicClient.getBalance({ address: alice.address }),
      ).toBeGreaterThan(before)
      expect(await domains.read.refunds([alice.address])).toBe(0n)
    })

    it("waits for both oracles' daily confirmations after 24 hours, and a withdrawal before them ends it", async () => {
      const { domains } = await load()
      const token = await register(domains, 'acme.com', alice.address)
      await wait(DAY)
      await domains.write.confirmAll({ account: simplexOracleClient.account })
      expect((await info(domains, 'acme.com')).state).toBe(State.Pending)

      await domains.write.withdraw([namehash('acme.com'), token], {
        account: fluxOracleClient.account,
      })
      expect((await info(domains, 'acme.com')).state).toBe(State.Unregistered)
      expect(await domains.read.refunds([alice.address])).toBe(PRICE)
    })
  })

  describe('verification', () => {
    it('is not verified after a withdrawal, and is verified again by fresh confirmations', async () => {
      const { domains } = await load()
      const token = await registered(domains, 'acme.com', alice.address)
      await domains.write.withdraw([namehash('acme.com'), token], {
        account: simplexOracleClient.account,
      })
      expect((await info(domains, 'acme.com')).state).toBe(State.Unverified)
      expect(await domains.read.text([namehash('acme.com'), CONTACT])).toBe('')

      await wait(1n)
      await domains.write.reconfirm([
        namehash('acme.com'),
        await confirmations(domains, 'acme.com', token),
      ])
      expect((await info(domains, 'acme.com')).state).toBe(State.Verified)
    })

    it('is not verified when a daily confirmation is older than 3 days', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      await wait(3n * DAY)
      await domains.write.confirmAll({ account: simplexOracleClient.account })
      await wait(1n)
      expect((await info(domains, 'acme.com')).state).toBe(State.Unverified)
      await domains.write.confirmAll({ account: fluxOracleClient.account })
      expect((await info(domains, 'acme.com')).state).toBe(State.Verified)
    })

    it('lists the tokens to check, with their withdrawals, until the grace period ends', async () => {
      const { domains } = await load()
      const token = await registered(domains, 'acme.com', alice.address)
      await domains.write.withdraw([namehash('acme.com'), token], {
        account: fluxOracleClient.account,
      })
      const [node, domain, current, pending, withdrawnAt] =
        await domains.read.domainAt([0n])
      expect([node, domain, current, pending]).toEqual([
        namehash('acme.com'),
        'acme.com',
        token,
        zeroHash,
      ])
      expect(withdrawnAt).toEqual([0n, await now()])

      const { paidUntil } = await info(domains, 'acme.com')
      await wait(paidUntil + 90n * DAY - (await now()) + 1n)
      const [, , afterGrace, , none] = await domains.read.domainAt([0n])
      expect([afterGrace, none]).toEqual([zeroHash, [0n, 0n]])
    })

    it('takes confirmations and withdrawals from the oracles only', async () => {
      const { domains } = await load()
      await expect(
        domains.write.confirmAll({ account: alice }),
      ).toBeRevertedWithCustomError('NotOracle')
      await expect(
        domains.write.withdraw([namehash('acme.com'), zeroHash], {
          account: alice,
        }),
      ).toBeRevertedWithCustomError('NotOracle')
    })
  })

  describe("owner's changes", () => {
    it('are applied after the waiting period, and the owner can cancel them', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      const node = namehash('acme.com')

      await domains.write.setLinks([node, links('https://smp.example/b')], {
        account: alice,
      })
      expect((await info(domains, 'acme.com')).pending.kind).toBe(Kind.SetLinks)
      await domains.write.cancel([node], { account: alice })
      expect((await info(domains, 'acme.com')).pending.kind).toBe(Kind.None)

      await domains.write.setLinks([node, links('https://smp.example/b')], {
        account: alice,
      })
      await wait(PERIOD - 10n)
      await confirmAll(domains)
      expect(await domains.read.text([node, CONTACT])).toBe(
        'https://smp.example/a#/?v=1',
      )
      await wait(10n)
      await confirmAll(domains)
      expect(await domains.read.text([node, CONTACT])).toBe(
        'https://smp.example/b',
      )
    })

    it('are refused to anyone but the owner, above 16 links, and while another change is pending', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      const node = namehash('acme.com')
      await expect(
        domains.write.setLinks([node, []], { account: bob }),
      ).toBeRevertedWithCustomError('NotOwner')
      const many = Array.from({ length: 17 }, (_, i) => ({
        key: `key${i}`,
        value: 'value',
      }))
      await expect(
        domains.write.setLinks([node, many], { account: alice }),
      ).toBeRevertedWithCustomError('TooManyLinks')
      await domains.write.setPeriod([node, DAY], { account: alice })
      await expect(
        domains.write.setLinks([node, []], { account: alice }),
      ).toBeRevertedWithCustomError('ChangePending')
      await expect(
        domains.write.setPeriod([node, 60n], { account: alice }),
      ).toBeRevertedWithCustomError('ChangePending')
    })

    it('limit a domain to 5 subdomains, each resolved with its own links', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      const node = namehash('acme.com')
      for (const label of ['a', 'b', 'c', 'd', 'e']) {
        await domains.write.setSubdomain(
          [node, label, links(`https://smp.example/${label}`)],
          {
            account: alice,
          },
        )
        await wait(PERIOD)
        await confirmAll(domains)
      }
      expect(await domains.read.subdomains([node])).toEqual([
        'a',
        'b',
        'c',
        'd',
        'e',
      ])
      expect(await domains.read.text([namehash('c.acme.com'), CONTACT])).toBe(
        'https://smp.example/c',
      )
      await expect(
        domains.write.setSubdomain([node, 'f', []], { account: alice }),
      ).toBeRevertedWithCustomError('TooManySubdomains')

      await domains.write.removeSubdomain([node, 'c'], { account: alice })
      await wait(PERIOD)
      await confirmAll(domains)
      expect(await domains.read.text([namehash('c.acme.com'), CONTACT])).toBe(
        '',
      )
      await domains.write.setSubdomain([node, 'f', []], { account: alice })
    })

    it('transfer the record by an offer and a claim, after the waiting period', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      const node = namehash('acme.com')
      await expect(
        domains.write.claim([node], { account: bob }),
      ).toBeRevertedWithCustomError('NotOffered')
      await domains.write.offer([node, bob.address], { account: alice })
      await domains.write.claim([node], { account: bob })
      expect((await info(domains, 'acme.com')).owner).toBe(
        getAddress(alice.address),
      )
      await wait(PERIOD)
      await confirmAll(domains)
      expect((await info(domains, 'acme.com')).owner).toBe(
        getAddress(bob.address),
      )
    })
  })

  describe('takeover', () => {
    it("replaces a pending owner's change and passes the record after the period, without subdomains", async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      const node = namehash('acme.com')
      await domains.write.setSubdomain(
        [node, 'support', links('https://smp.example/s')],
        {
          account: alice,
        },
      )
      await wait(PERIOD)
      await confirmAll(domains)
      await domains.write.setLinks([node, links('https://smp.example/c')], {
        account: alice,
      })

      const token = await domains.read.tokenOf([
        'acme.com',
        bob.address,
        random(2),
      ])
      await domains.write.takeover(
        [
          'acme.com',
          random(2),
          links('https://smp.example/bob'),
          await confirmations(domains, 'acme.com', token),
        ],
        { account: bob, value: PRICE },
      )
      const pending = await info(domains, 'acme.com')
      expect(pending.pending.kind).toBe(Kind.Takeover)
      expect(pending.pending.effectiveAt).toBe((await now()) + PERIOD)
      await expect(
        domains.write.cancel([node], { account: alice }),
      ).toBeRevertedWithCustomError('NothingToCancel')

      await wait(PERIOD)
      await confirmAll(domains)
      const after = await info(domains, 'acme.com')
      expect(after.owner).toBe(getAddress(bob.address))
      expect(after.token).toBe(token)
      expect(await domains.read.text([node, CONTACT])).toBe(
        'https://smp.example/bob',
      )
      expect(await domains.read.subdomains([node])).toEqual([])
      expect(
        await domains.read.text([namehash('support.acme.com'), CONTACT]),
      ).toBe('')
    })

    it('keeps the record pending when the grace period ends before the takeover', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      const { paidUntil } = await info(domains, 'acme.com')
      await wait(paidUntil + 89n * DAY - (await now()))
      await confirmAll(domains)
      expect((await info(domains, 'acme.com')).state).toBe(State.Expired)
      const token = await domains.read.tokenOf([
        'acme.com',
        bob.address,
        random(2),
      ])
      await domains.write.takeover(
        [
          'acme.com',
          random(2),
          [],
          await confirmations(domains, 'acme.com', token),
        ],
        { account: bob, value: PRICE },
      )

      await wait(2n * DAY)
      expect((await info(domains, 'acme.com')).state).toBe(State.Pending)
      const aliceToken = await domains.read.tokenOf([
        'acme.com',
        alice.address,
        random(1),
      ])
      const aliceConfirmations = await confirmations(
        domains,
        'acme.com',
        aliceToken,
      )
      await expect(
        domains.write.register(
          ['acme.com', random(1), PERIOD, [], aliceConfirmations],
          { account: alice, value: PRICE },
        ),
      ).toBeRevertedWithCustomError('WrongState')

      await wait(PERIOD)
      await confirmAll(domains)
      expect((await info(domains, 'acme.com')).owner).toBe(
        getAddress(bob.address),
      )
    })

    it('waits at least 24 hours when the owner chose a shorter period', async () => {
      const { domains } = await load()
      await register(
        domains,
        'acme.com',
        alice.address,
        'https://smp.example/a',
        300n,
      )
      await wait(DAY)
      await confirmAll(domains)
      const token = await domains.read.tokenOf([
        'acme.com',
        bob.address,
        random(2),
      ])
      await domains.write.takeover(
        [
          'acme.com',
          random(2),
          [],
          await confirmations(domains, 'acme.com', token),
        ],
        { account: bob, value: PRICE },
      )
      expect((await info(domains, 'acme.com')).pending.effectiveAt).toBe(
        (await now()) + DAY,
      )
    })
  })

  describe('payment', () => {
    it("relays the owner's signed call, paid with the registrar's credits", async () => {
      const { domains } = await load()
      await domains.write.setRegistrarCredits([registrar.address, 3], {
        account: guardian,
      })
      const token = await domains.read.tokenOf([
        'acme.com',
        nameKey.address,
        random(1),
      ])
      const data = encodeFunctionData({
        abi: domains.abi,
        functionName: 'register',
        args: [
          'acme.com',
          random(1),
          PERIOD,
          links('https://smp.example/k'),
          await confirmations(domains, 'acme.com', token),
        ],
      })
      const deadline = (await now()) + HOUR
      const signature = await nameKeyClient.signTypedData({
        account: nameKey,
        domain: {
          name: 'WebDomains',
          version: '1',
          chainId: await publicClient.getChainId(),
          verifyingContract: domains.address,
        },
        types: {
          Relay: [
            { name: 'signer', type: 'address' },
            { name: 'data', type: 'bytes' },
            { name: 'nonce', type: 'uint256' },
            { name: 'deadline', type: 'uint256' },
          ],
        },
        primaryType: 'Relay',
        message: { signer: nameKey.address, data, nonce: 0n, deadline },
      })
      await domains.write.relay(
        [nameKey.address, data, 0n, deadline, signature],
        {
          account: registrar,
        },
      )
      expect(await domains.read.registrarCredits([registrar.address])).toBe(1n)
      expect((await info(domains, 'acme.com')).pending.account).toBe(
        getAddress(nameKey.address),
      )
      await expect(
        domains.write.relay([nameKey.address, data, 0n, deadline, signature], {
          account: registrar,
        }),
      ).toBeRevertedWithCustomError('InvalidNonce')
    })

    it('runs for 2 years, expires, can be renewed for 2 years in the grace period, then becomes free', async () => {
      const { domains } = await load()
      await register(domains, 'acme.com', alice.address)
      const { pending } = await info(domains, 'acme.com')
      await wait(DAY)
      await confirmAll(domains)
      const node = namehash('acme.com')
      const { paidUntil } = await info(domains, 'acme.com')
      expect(paidUntil).toBe(pending.effectiveAt + 2n * YEAR)
      await wait(paidUntil - (await now()) + 1n)
      await confirmAll(domains)
      expect((await info(domains, 'acme.com')).state).toBe(State.Expired)

      await domains.write.renew([node], { account: bob, value: PRICE })
      expect((await info(domains, 'acme.com')).paidUntil).toBe(
        paidUntil + 2n * YEAR,
      )
      expect((await info(domains, 'acme.com')).state).toBe(State.Verified)
      await expect(
        domains.write.renew([node], { account: bob, value: PRICE }),
      ).toBeRevertedWithCustomError('TermTooLong')

      await wait(2n * YEAR + 90n * DAY + 1n)
      await confirmAll(domains)
      expect((await info(domains, 'acme.com')).state).toBe(State.Unregistered)
      await register(domains, 'acme.com', bob.address)
      expect((await info(domains, 'acme.com')).state).toBe(State.Pending)
    })

    it('keeps escrowed payments out of the funds the beneficiary withdraws', async () => {
      const { domains } = await load()
      await registered(domains, 'acme.com', alice.address)
      await register(domains, 'acme.org', bob.address)
      await domains.write.settle([namehash('acme.com')])
      await expect(
        domains.write.withdrawFunds([PRICE + 1n], { account: guardian }),
      ).toBeRevertedWithCustomError('InsufficientFunds')
      await expect(
        domains.write.withdrawFunds([PRICE], { account: admin }),
      ).toBeRevertedWithCustomError('NotBeneficiary')
      await domains.write.withdrawFunds([PRICE], { account: guardian })
    })

    it('charges 2 years at the base yearly price of .simplex names in ETH, and refunds the excess', async () => {
      const { domains } = await load()
      expect(await domains.read.price()).toBe(PRICE)
      const token = await domains.read.tokenOf([
        'acme.com',
        alice.address,
        random(1),
      ])
      await expect(
        domains.write.register(
          [
            'acme.com',
            random(1),
            PERIOD,
            [],
            await confirmations(domains, 'acme.com', token),
          ],
          { account: alice, value: PRICE - 1n },
        ),
      ).toBeRevertedWithCustomError('InsufficientPayment')
      await domains.write.register(
        [
          'acme.com',
          random(1),
          PERIOD,
          [],
          await confirmations(domains, 'acme.com', token),
        ],
        { account: alice, value: PRICE * 2n },
      )
      expect(await publicClient.getBalance({ address: domains.address })).toBe(
        PRICE,
      )
    })
  })

  describe('administration', () => {
    it('lets the owner set the oracles, and the beneficiary set registrar credits', async () => {
      const { domains } = await load()
      await expect(
        domains.write.setOracles([[alice.address, bob.address]], {
          account: alice,
        }),
      ).toBeRevertedWithString('Ownable: caller is not the owner')
      await domains.write.setOracles([[alice.address, bob.address]], {
        account: admin,
      })
      expect(await domains.read.oracles()).toEqual([
        getAddress(alice.address),
        getAddress(bob.address),
      ])
      await expect(
        domains.write.setRegistrarCredits([registrar.address, 1], {
          account: admin,
        }),
      ).toBeRevertedWithCustomError('NotBeneficiary')
    })

    it('keeps the storage layout of its snapshot', async () => {
      const lines = (members: StorageMember[], indent = ''): string[] =>
        members.flatMap(
          ({ slot, offset, numberOfBytes, label, type, members }) => [
            `${indent}${slot}:${offset}+${numberOfBytes} ${label} ${type}`,
            ...lines(members, `${indent}  `),
          ],
        )
      const layout = lines(
        (await storageLayout(hre.artifacts, 'WebDomains')).map(
          ({ contract, label, ...variable }) => ({
            ...variable,
            label: `${contract}.${label}`,
          }),
        ),
      )
      await expect(`${JSON.stringify(layout, null, 2)}\n`).toMatchFileSnapshot(
        './__snapshots__/webDomainsStorageLayout.json',
      )
    })
  })
})
