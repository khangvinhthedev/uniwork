import { PrismaClient } from '@prisma/client'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  updateApplicationStatus,
  withdrawApplication,
} from '../src/modules/applications/applications.service.js'

/**
 * Khe đua giữa "sinh viên rút đơn" và "nhà tuyển dụng đổi trạng thái".
 *
 * Tái hiện TẤT ĐỊNH bằng khoá hàng: một transaction đổi trạng thái nhưng CHƯA
 * commit, rồi mới gọi service. Service đọc thấy trạng thái cũ, câu ghi của nó
 * đứng chờ khoá; lúc commit thì điều kiện trong `where` phải được xét lại.
 */

const prisma = new PrismaClient()

let svId: string
let ntdId: string
let jobId: string
let donId: string

beforeEach(async () => {
  const sv = await prisma.user.upsert({
    where: { email: 'don-dua-sv@test.local' },
    update: {},
    create: { email: 'don-dua-sv@test.local', role: 'STUDENT', passwordHash: null },
  })
  svId = sv.id
  const hs = await prisma.studentProfile.upsert({
    where: { userId: sv.id },
    update: {},
    create: { userId: sv.id, fullName: 'Lê Văn Đua' },
  })
  const u = await prisma.user.upsert({
    where: { email: 'don-dua-ntd@test.local' },
    update: {},
    create: { email: 'don-dua-ntd@test.local', role: 'EMPLOYER', passwordHash: null },
  })
  ntdId = u.id
  const ep = await prisma.employerProfile.upsert({
    where: { userId: u.id },
    update: {},
    create: { userId: u.id, companyName: 'Quán Đua Đơn', verifiedAt: new Date() },
  })
  const job =
    (await prisma.job.findFirst({ where: { employerProfileId: ep.id } })) ??
    (await prisma.job.create({
      data: {
        employerProfileId: ep.id,
        title: 'Tin của Quán Đua Đơn',
        description: 'Mô tả đủ dài cho ràng buộc của bảng Job.',
        city: 'Hà Nội',
        district: 'Cầu Giấy',
        salaryUnit: 'HOUR',
        salaryNegotiable: true,
        scheduleType: 'RECURRING',
        deadline: new Date(Date.now() + 30 * 86_400_000),
        status: 'OPEN',
        publishedAt: new Date(),
      },
    }))
  jobId = job.id
  await prisma.application.deleteMany({ where: { studentProfileId: hs.id } })
  donId = (
    await prisma.application.create({
      data: { jobId, studentProfileId: hs.id, status: 'PENDING' },
    })
  ).id
})

afterAll(async () => {
  await prisma.$disconnect()
})

/** Đổi đơn sang `status` và giữ khoá cho tới khi `viec` đã đứng chờ, rồi mới commit. */
async function chenNgang(status: 'WITHDRAWN' | 'REJECTED', viec: () => Promise<unknown>) {
  let ketQua!: Promise<unknown>
  await prisma.$transaction(
    async (tx) => {
      await tx.application.update({ where: { id: donId }, data: { status } })
      ketQua = viec().then(
        () => 'ghi-de',
        (loi: unknown) => loi,
      )
      for (let i = 0; i < 100; i++) {
        const [dong] = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`
        if (Number(dong?.n) > 0) return
        await new Promise((xong) => setTimeout(xong, 50))
      }
      throw new Error('service không đứng chờ khoá — không tái hiện được khe đua')
    },
    { timeout: 20_000 },
  )
  return ketQua
}

const trangThai = async () =>
  (await prisma.application.findUniqueOrThrow({ where: { id: donId } })).status

describe('hai người đổi cùng một đơn', () => {
  it('sinh viên vừa rút, NTD mời phỏng vấn → 409, đơn VẪN là đã rút', async () => {
    const loi = await chenNgang('WITHDRAWN', () =>
      updateApplicationStatus(ntdId, jobId, donId, { status: 'SHORTLISTED' }),
    )

    expect(loi).toMatchObject({ status: 409 })
    expect(await trangThai()).toBe('WITHDRAWN')
    expect(await prisma.applicationEvent.count({ where: { applicationId: donId } })).toBe(0)
  })

  it('NTD vừa từ chối, sinh viên bấm rút → 409, đơn VẪN là bị từ chối', async () => {
    const loi = await chenNgang('REJECTED', () => withdrawApplication(svId, donId))

    expect(loi).toMatchObject({ status: 409 })
    expect(await trangThai()).toBe('REJECTED')
    expect(await prisma.applicationEvent.count({ where: { applicationId: donId } })).toBe(0)
  })
})
