import hre from 'hardhat'
import {
  encodeAbiParameters,
  getAddress,
  keccak256,
  labelhash,
  numberToHex,
  zeroAddress,
} from 'viem'
import { describe, expect, it } from 'vitest'

import {
  acceptGeneralTermsForClaim,
  acceptGeneralTermsForRenewal,
  commitUnderCommunityTerms,
  commitUnderGeneralTerms,
  COMMUNITY_TERMS,
  COMMUNITY_TERMS_LINK,
  deployNamesV2,
  GENERAL_TERMS,
  GENERAL_TERMS_LINK,
  implementationOf,
  MIN_DISPUTE_DAYS,
  MIN_REGISTRATION,
  PRICE_BASE,
  PRICE_EXCEPTIONS,
  proxyAdminOf,
  Reason,
  registerWithCredit,
  registration,
  signGeneralTermsAcceptance,
  storageLayout,
  TLD,
  TLD_NODE,
  YEAR,
  YEAR_PRICE_USD,
} from './fixtures/namesV2.js'
import { DAY } from '../fixtures/constants.js'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const [
  ,
  adminClient,
  ownerClient,
  guardianClient,
  registrarClient,
  aliceClient,
  bobClient,
] = await connection.viem.getWalletClients()
const admin = adminClient.account
const owner = ownerClient.account
const guardian = guardianClient.account
const registrar = registrarClient.account
const alice = aliceClient.account
const bob = bobClient.account

const PAID = 'paidbefore'
const COMMUNITY = 'community'
const BRAND = 'brandname'
const PAID_AFTER = registration('paidafter', alice.address)
const ALLOWANCE_USD = 1000n * YEAR_PRICE_USD
const UPGRADE_ORDER = ['controller', 'namePolicy', 'sponsor'] as const
type Upgraded = (typeof UPGRADE_ORDER)[number]

const id = (label: string) => BigInt(labelhash(label))

const controllerLayout = await storageLayout(hre.artifacts, 'SimplexController')

async function controllerWord(controller: `0x${string}`, label: string) {
  const { slot } = controllerLayout.find(
    (variable) => variable.label === label,
  )!
  return BigInt(
    (await publicClient.getStorageAt({
      address: controller,
      slot: numberToHex(slot, { size: 32 }),
    }))!,
  )
}

async function registrarAllowanceWord(sponsor: `0x${string}`) {
  return BigInt(
    (await publicClient.getStorageAt({
      address: sponsor,
      slot: keccak256(
        encodeAbiParameters(
          [{ type: 'address' }, { type: 'uint256' }],
          [registrar.address, 0n],
        ),
      ),
    }))!,
  )
}

async function timeOf(hash: `0x${string}`) {
  const { blockNumber } = await publicClient.waitForTransactionReceipt({ hash })
  return (await publicClient.getBlock({ blockNumber })).timestamp
}

async function upgrade(
  proxy: { address: `0x${string}` },
  implementation: `0x${string}`,
) {
  const proxyAdmin = await proxyAdminOf(connection, proxy.address)
  await proxyAdmin.write.upgradeAndCall(
    [proxy.address, implementation, '0x'],
    { account: admin },
  )
  expect(await implementationOf(connection, proxy.address)).toBe(
    getAddress(implementation),
  )
}

async function upgradeAll(
  proxies: Record<Upgraded, { address: `0x${string}` }>,
  implementations: Record<Upgraded, `0x${string}`>,
) {
  for (const contract of UPGRADE_ORDER)
    await upgrade(proxies[contract], implementations[contract])
}

async function fixture() {
  const f = await deployNamesV2(connection, {
    owner: admin.address,
    beneficiary: admin.address,
    guardian: null,
  })
  const candidates = {
    controller: await implementationOf(connection, f.controller.address),
    namePolicy: await implementationOf(connection, f.namePolicy.address),
    sponsor: await implementationOf(connection, f.sponsor.address),
  }
  const viem = connection.viem
  await upgradeAll(f, {
    controller: (await viem.deployContract('SimplexControllerV2_2', []))
      .address,
    namePolicy: (
      await viem.deployContract('SimplexNamePolicyV2_2', [
        f.controller.address,
        f.baseRegistrar.address,
      ])
    ).address,
    sponsor: (
      await viem.deployContract('SimplexSponsorV2_2', [f.controller.address])
    ).address,
  })
  const deployed = {
    controller: await viem.getContractAt(
      'SimplexControllerV2_2',
      f.controller.address,
    ),
    namePolicy: await viem.getContractAt(
      'SimplexNamePolicyV2_2',
      f.namePolicy.address,
    ),
    sponsor: await viem.getContractAt('SimplexSponsorV2_2', f.sponsor.address),
  }
  const nextResolver = await viem.deployContract('SimplexResolver', [
    f.ens.address,
    f.subnameRegistrar.address,
    f.controller.address,
    zeroAddress,
  ])
  const nextOracle = await viem.deployContract('SimplexPriceOracle', [
    f.dummyOracle.address,
    8,
    PRICE_BASE,
    PRICE_EXCEPTIONS,
  ])

  const { controller, sponsor, namePolicy } = deployed
  await controller.write.transferOwnership([owner.address], { account: admin })
  await controller.write.acceptOwnership({ account: owner })
  await controller.write.setBeneficiary([guardian.address], { account: admin })
  await controller.write.setSponsor([sponsor.address], { account: owner })
  await controller.write.setDefaultResolver([nextResolver.address], {
    account: owner,
  })
  await controller.write.setNamePolicy([namePolicy.address], { account: owner })
  await controller.write.setDirectRegistrationOpen([true], { account: guardian })
  await controller.write.setMinCharLength([5], { account: owner })
  await controller.write.setPriceOracle([nextOracle.address], {
    account: owner,
  })
  await namePolicy.write.setGeneralTerms([GENERAL_TERMS_LINK], {
    account: owner,
  })
  await namePolicy.write.setCommunityTerms([COMMUNITY_TERMS_LINK], {
    account: owner,
  })
  await namePolicy.write.addReservedNames([[BRAND], Reason.Trademark], {
    account: guardian,
  })
  await namePolicy.write.addCommunityNames([[COMMUNITY]], { account: guardian })
  await sponsor.write.setRegistrarAllowance([registrar.address, ALLOWANCE_USD], {
    account: guardian,
  })

  const paid = registration(PAID, alice.address)
  await commitUnderGeneralTerms(connection, controller, paid, { account: alice })
  const paidAt = await timeOf(
    await controller.write.register([paid], {
      account: alice,
      value: 2n * YEAR_PRICE_USD,
    }),
  )
  const listed = registration(COMMUNITY, bob.address)
  await commitUnderCommunityTerms(connection, controller, listed, {
    account: bob,
  })
  const sponsoredAt = await timeOf(
    await registerWithCredit(connection, sponsor, listed, {
      account: registrar,
    }),
  )
  await acceptGeneralTermsForRenewal(connection, controller, PAID, YEAR, {
    account: alice,
  })
  await acceptGeneralTermsForClaim(
    connection,
    f.baseRegistrar,
    id(PAID),
    alice.address,
    { account: bob },
  )
  const committedAt = await timeOf(
    await namePolicy.write.commitUnderGeneralTermsWithSig(
      await signGeneralTermsAcceptance(connection, controller, PAID_AFTER),
      { account: registrar },
    ),
  )

  return {
    ...f,
    candidates,
    deployed,
    nextResolver,
    nextOracle,
    paidAt,
    sponsoredAt,
    committedAt,
  }
}
const load = () => connection.networkHelpers.loadFixture(fixture)
type Fixture = Awaited<ReturnType<typeof fixture>>

async function upgraded() {
  const f = await load()
  await upgradeAll(f, f.candidates)
  return f
}

async function storedState(f: Fixture) {
  const { controller, namePolicy, sponsor, baseRegistrar } = f
  const commitment = await controller.read.makeCommitment([PAID_AFTER])
  const name = async (label: string) => ({
    owner: await baseRegistrar.read.ownerOf([id(label)]),
    expires: await baseRegistrar.read.nameExpires([id(label)]),
    disputeUntil: await baseRegistrar.read.disputeUntil([id(label)]),
  })
  return {
    controller: {
      _initialized: await controllerWord(controller.address, '_initialized'),
      base: await controllerWord(controller.address, 'base'),
      _reentrancyStatus: await controllerWord(
        controller.address,
        '_reentrancyStatus',
      ),
      guardian: await controllerWord(controller.address, 'guardian'),
      owner: await controller.read.owner(),
      pendingOwner: await controller.read.pendingOwner(),
      beneficiary: await controller.read.beneficiary(),
      sponsor: await controller.read.sponsor(),
      namePolicy: await controller.read.namePolicy(),
      defaultResolver: await controller.read.defaultResolver(),
      wasDefaultResolver: [
        await controller.read.wasDefaultResolver([f.resolver.address]),
        await controller.read.wasDefaultResolver([f.nextResolver.address]),
      ],
      publicSalesOpen: await controller.read.publicSalesOpen(),
      prices: await controller.read.prices(),
      minCharLength: await controller.read.minCharLength(),
      commitments: await controller.read.commitments([commitment]),
      ens: await controller.read.ens(),
      minCommitmentAge: await controller.read.minCommitmentAge(),
      maxCommitmentAge: await controller.read.maxCommitmentAge(),
      tldNode: await controller.read.tldNode(),
      tldSuffix: await controller.read.tldSuffix(),
      smpxNft: await controller.read.smpxNft(),
      nftGateEnabled: await controller.read.nftGateEnabled(),
    },
    namePolicy: {
      generalTermsLink: await namePolicy.read.generalTermsLink(),
      generalTermsHash: await namePolicy.read.generalTermsHash(),
      communityTermsLink: await namePolicy.read.communityTermsLink(),
      communityTermsHash: await namePolicy.read.communityTermsHash(),
      reservedNames: await namePolicy.read.reservedNames([labelhash(BRAND)]),
      communityNames: await namePolicy.read.communityNames([
        labelhash(COMMUNITY),
      ]),
      acceptedTerms: await namePolicy.read.acceptedTerms([
        commitment,
        alice.address,
      ]),
      acceptedClaimTerms: await namePolicy.read.acceptedClaimTerms([
        id(PAID),
        alice.address,
        bob.address,
        await baseRegistrar.read.offers([id(PAID)]),
      ]),
      acceptedRenewalTerms: await namePolicy.read.acceptedRenewalTerms([
        id(PAID),
        alice.address,
        await baseRegistrar.read.nameExpires([id(PAID)]),
        YEAR,
      ]),
      nonces: await namePolicy.read.nonces([alice.address]),
    },
    sponsor: {
      registrarAllowance: await registrarAllowanceWord(sponsor.address),
      nonces: await sponsor.read.nonces([bob.address]),
    },
    names: {
      [PAID]: await name(PAID),
      [COMMUNITY]: await name(COMMUNITY),
    },
  }
}

async function registerOnCredit(
  f: Fixture,
  sponsor: Fixture['sponsor'] | Fixture['deployed']['sponsor'],
  label: string,
) {
  const reg = registration(label, bob.address)
  await commitUnderGeneralTerms(connection, f.controller, reg, { account: bob })
  await registerWithCredit(connection, sponsor, reg, { account: registrar })
}

describe('the upgrade from simplex-mainnet-v2.2', () => {
  it('every stored value is unchanged after the upgrade of the controller, then of the name policy, then of the sponsor, and the guardian stays unset', async () => {
    const f = await load()
    const written = {
      controller: {
        _initialized: 1n,
        base: BigInt(f.baseRegistrar.address),
        _reentrancyStatus: 1n,
        guardian: 0n,
        owner: getAddress(owner.address),
        pendingOwner: zeroAddress,
        beneficiary: getAddress(guardian.address),
        sponsor: getAddress(f.sponsor.address),
        namePolicy: getAddress(f.namePolicy.address),
        defaultResolver: getAddress(f.nextResolver.address),
        wasDefaultResolver: [true, true],
        publicSalesOpen: true,
        prices: getAddress(f.nextOracle.address),
        minCharLength: 5,
        commitments: f.committedAt,
        ens: getAddress(f.ens.address),
        minCommitmentAge: 1n,
        maxCommitmentAge: 86400n,
        tldNode: TLD_NODE,
        tldSuffix: `.${TLD}`,
        smpxNft: zeroAddress,
        nftGateEnabled: false,
      },
      namePolicy: {
        generalTermsLink: GENERAL_TERMS_LINK,
        generalTermsHash: GENERAL_TERMS,
        communityTermsLink: COMMUNITY_TERMS_LINK,
        communityTermsHash: COMMUNITY_TERMS,
        reservedNames: Reason.Trademark,
        communityNames: true,
        acceptedTerms: GENERAL_TERMS,
        acceptedClaimTerms: GENERAL_TERMS,
        acceptedRenewalTerms: GENERAL_TERMS,
        nonces: 1n,
      },
      sponsor: {
        registrarAllowance: ALLOWANCE_USD - 2n * YEAR_PRICE_USD,
        nonces: 1n,
      },
      names: {
        [PAID]: {
          owner: getAddress(alice.address),
          expires: f.paidAt + MIN_REGISTRATION,
          disputeUntil: f.paidAt + MIN_DISPUTE_DAYS * DAY,
        },
        [COMMUNITY]: {
          owner: getAddress(bob.address),
          expires: f.sponsoredAt + MIN_REGISTRATION,
          disputeUntil: f.sponsoredAt + MIN_DISPUTE_DAYS * DAY,
        },
      },
    }
    expect(await storedState(f)).toEqual(written)
    for (const contract of UPGRADE_ORDER) {
      await upgrade(f[contract], f.candidates[contract])
      expect(await storedState(f), contract).toEqual(written)
    }
  })

  it('a name is registered on credit through the deployed sponsor between the upgrades of the name policy and the sponsor', async () => {
    const f = await load()
    await upgrade(f.controller, f.candidates.controller)
    await upgrade(f.namePolicy, f.candidates.namePolicy)
    await registerOnCredit(f, f.deployed.sponsor, 'midupgrade')
    expect(await f.baseRegistrar.read.ownerOf([id('midupgrade')])).toBe(
      getAddress(bob.address),
    )
    expect(
      await f.deployed.sponsor.read.registrarAllowance([registrar.address]),
    ).toBe(ALLOWANCE_USD - 4n * YEAR_PRICE_USD)
  })

  describe('after the three upgrades', () => {
    it('the guardian Safe, still the beneficiary, holds no guardian power until the owner sets the guardian', async () => {
      const f = await upgraded()
      const until = await f.baseRegistrar.read.disputeUntil([id(PAID)])
      const powers = [
        [
          () =>
            f.controller.write.setDirectRegistrationOpen([false], {
              account: guardian,
            }),
          'NotOwnerOrGuardian',
        ],
        [
          () =>
            f.namePolicy.write.addReservedNames([['heldname'], Reason.Trademark], {
              account: guardian,
            }),
          'NotOwnerOrGuardian',
        ],
        [
          () =>
            f.namePolicy.write.setReservationReason([[BRAND], Reason.Community], {
              account: guardian,
            }),
          'NotOwnerOrGuardian',
        ],
        [
          () =>
            f.namePolicy.write.addCommunityNames([['citynames']], {
              account: guardian,
            }),
          'NotOwnerOrGuardian',
        ],
        [
          () =>
            f.sponsor.write.setRegistrarCredits([registrar.address, 2], {
              account: guardian,
            }),
          'NotGuardian',
        ],
        [
          () => f.controller.write.unregister([PAID, until], { account: guardian }),
          'NotOwnerOrGuardian',
        ],
      ] as const
      for (const [power, error] of powers)
        await expect(power()).toBeRevertedWithCustomError(error)

      await f.controller.write.setGuardian([guardian.address], { account: owner })
      for (const [power] of powers) await power()
      expect(await f.controller.read.directRegistrationOpen()).toBe(false)
      expect(await f.namePolicy.read.reservedNames([labelhash(BRAND)])).toBe(
        Reason.Community,
      )
      expect(await f.sponsor.read.registrarCredits([registrar.address])).toBe(2n)
      expect(await f.baseRegistrar.read.nameExpires([id(PAID)])).toBe(0n)
    })

    it('withdraw pays the beneficiary when the owner calls it, and is refused to an account outside the roles', async () => {
      const f = await upgraded()
      const balance = await publicClient.getBalance({
        address: f.controller.address,
      })
      expect(balance).toBeGreaterThan(0n)
      await expect(
        f.controller.write.withdraw({ account: alice }),
      ).toBeRevertedWithCustomError('NotOwnerGuardianOrBeneficiary')
      const before = await publicClient.getBalance({ address: guardian.address })
      await f.controller.write.withdraw({ account: owner })
      expect(
        (await publicClient.getBalance({ address: guardian.address })) - before,
      ).toBe(balance)
    })

    it('registrar credits start at zero, and a name is registered on credit once the guardian grants them', async () => {
      const f = await upgraded()
      expect(await f.sponsor.read.registrarCredits([registrar.address])).toBe(0n)
      await f.controller.write.setGuardian([guardian.address], { account: owner })
      await f.sponsor.write.setRegistrarCredits([registrar.address, 2], {
        account: guardian,
      })
      await registerOnCredit(f, f.sponsor, 'creditafter')
      expect(await f.baseRegistrar.read.ownerOf([id('creditafter')])).toBe(
        getAddress(bob.address),
      )
      expect(await f.sponsor.read.registrarCredits([registrar.address])).toBe(0n)
      expect(await f.sponsor.read.nonces([bob.address])).toBe(2n)
    })
  })
})
