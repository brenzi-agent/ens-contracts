import hre from 'hardhat'
import { getAddress, parseEther, zeroAddress } from 'viem'
import { describe, expect, it } from 'vitest'

import { deployNamesV2 } from './fixtures/namesV2.js'

const connection = await hre.network.connect()
const publicClient = await connection.viem.getPublicClient()
const testClient = await connection.viem.getTestClient()
const [ownerClient, guardianClient, treasuryClient, aliceClient] =
  await connection.viem.getWalletClients()
const owner = ownerClient.account
const guardian = guardianClient.account
const treasury = treasuryClient.account
const alice = aliceClient.account

async function fixture() {
  return deployNamesV2(connection, {
    owner: owner.address,
    beneficiary: guardian.address,
  })
}
const load = () => connection.networkHelpers.loadFixture(fixture)

async function apart() {
  return deployNamesV2(connection, {
    owner: owner.address,
    beneficiary: treasury.address,
    guardian: guardian.address,
  })
}

async function upgraded() {
  return deployNamesV2(connection, {
    owner: owner.address,
    beneficiary: guardian.address,
    guardian: null,
  })
}
const loadApart = () => connection.networkHelpers.loadFixture(apart)

describe('beneficiary', () => {
  it('is set by the owner while unset, and by itself afterwards', async () => {
    const { controller } = await load()
    expect((await controller.read.beneficiary()).toLowerCase()).toBe(
      guardian.address.toLowerCase(),
    )
    // the owner has spent its one chance
    await expect(
      controller.write.setBeneficiary([alice.address], { account: owner }),
    ).toBeRevertedWithCustomError('NotBeneficiary')
    // the beneficiary can hand it on
    await controller.write.setBeneficiary([alice.address], {
      account: guardian,
    })
    expect((await controller.read.beneficiary()).toLowerCase()).toBe(
      alice.address.toLowerCase(),
    )
  })

  it('rejects the zero address, so the role cannot be dropped by accident', async () => {
    const { controller } = await load()
    await expect(
      controller.write.setBeneficiary([zeroAddress], { account: guardian }),
    ).toBeRevertedWithCustomError('ZeroAddress')
  })

  it('withdraw pays the beneficiary, not the owner, also when the owner calls it', async () => {
    const { controller } = await load()
    await testClient.setBalance({
      address: controller.address,
      value: parseEther('1'),
    })
    const before = await publicClient.getBalance({ address: guardian.address })
    await controller.write.withdraw({ account: owner })
    const after = await publicClient.getBalance({ address: guardian.address })
    expect(after - before).toBe(parseEther('1'))
    expect(await publicClient.getBalance({ address: controller.address })).toBe(
      0n,
    )
  })
})

describe('guardian', () => {
  it('is set by the owner while unset, and by itself afterwards', async () => {
    const { controller } = await loadApart()
    expect(await controller.read.guardian()).toBe(getAddress(guardian.address))
    await expect(
      controller.write.setGuardian([alice.address], { account: owner }),
    ).toBeRevertedWithCustomError('NotGuardian')
    await controller.write.setGuardian([alice.address], { account: guardian })
    expect(await controller.read.guardian()).toBe(getAddress(alice.address))
  })

  it('rejects the zero address, so the role cannot be dropped by accident', async () => {
    const { controller } = await loadApart()
    await expect(
      controller.write.setGuardian([zeroAddress], { account: guardian }),
    ).toBeRevertedWithCustomError('ZeroAddress')
  })

  it('withdraw is called by the owner, the guardian or the beneficiary, and refused to anyone else', async () => {
    const { controller } = await loadApart()
    await testClient.setBalance({
      address: controller.address,
      value: parseEther('1'),
    })
    await expect(
      controller.write.withdraw({ account: alice }),
    ).toBeRevertedWithCustomError('NotOwnerGuardianOrBeneficiary')
    for (const account of [owner, guardian, treasury]) {
      await testClient.setBalance({
        address: controller.address,
        value: parseEther('1'),
      })
      await controller.write.withdraw({ account })
      expect(
        await publicClient.getBalance({ address: controller.address }),
      ).toBe(0n)
    }
  })

  it('leaves a beneficiary apart from it with withdraw() and none of its powers', async () => {
    const { controller, namePolicy, sponsor } = await loadApart()
    await testClient.setBalance({
      address: controller.address,
      value: parseEther('1'),
    })
    const before = await publicClient.getBalance({ address: treasury.address })
    await controller.write.withdraw({ account: guardian })
    expect(
      (await publicClient.getBalance({ address: treasury.address })) - before,
    ).toBe(parseEther('1'))

    await expect(
      controller.write.setDirectRegistrationOpen([true], { account: treasury }),
    ).toBeRevertedWithCustomError('NotOwnerOrGuardian')
    await expect(
      controller.write.unregister(['anyname', 0n], { account: treasury }),
    ).toBeRevertedWithCustomError('NotOwnerOrGuardian')
    await expect(
      namePolicy.write.addReservedNames([['anyname'], 1], { account: treasury }),
    ).toBeRevertedWithCustomError('NotOwnerOrGuardian')
    await expect(
      namePolicy.write.setReservationReason([['anyname'], 1], {
        account: treasury,
      }),
    ).toBeRevertedWithCustomError('NotOwnerOrGuardian')
    await expect(
      namePolicy.write.addCommunityNames([['anyname']], { account: treasury }),
    ).toBeRevertedWithCustomError('NotOwnerOrGuardian')
    await expect(
      sponsor.write.setRegistrarCredits([alice.address, 1], {
        account: treasury,
      }),
    ).toBeRevertedWithCustomError('NotGuardian')
    await expect(
      controller.write.setGuardian([treasury.address], { account: treasury }),
    ).toBeRevertedWithCustomError('NotGuardian')
  })

  it('after an upgrade, holds no power until the owner sets it, then holds all of them', async () => {
    const { controller, namePolicy, sponsor } = await connection.networkHelpers.loadFixture(upgraded)
    expect(await controller.read.guardian()).toBe(zeroAddress)
    const powers = [
      [() => controller.write.setDirectRegistrationOpen([true], { account: guardian }), 'NotOwnerOrGuardian'],
      [() => namePolicy.write.addReservedNames([['heldname'], 1], { account: guardian }), 'NotOwnerOrGuardian'],
      [() => namePolicy.write.setReservationReason([['heldname'], 2], { account: guardian }), 'NotOwnerOrGuardian'],
      [() => namePolicy.write.addCommunityNames([['citynames']], { account: guardian }), 'NotOwnerOrGuardian'],
      [() => sponsor.write.setRegistrarCredits([alice.address, 1], { account: guardian }), 'NotGuardian'],
    ] as const
    for (const [power, error] of powers)
      await expect(power()).toBeRevertedWithCustomError(error)

    await controller.write.setGuardian([guardian.address], { account: owner })
    for (const [power] of powers) await power()
    expect(await controller.read.directRegistrationOpen()).toBe(true)
    expect(await sponsor.read.registrarCredits([alice.address])).toBe(1n)
  })
})
