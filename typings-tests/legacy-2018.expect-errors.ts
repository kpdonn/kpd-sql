/**
 * The 2018 "these must not compile" file.
 *
 * The query in every case is as it was written then. What changed:
 *
 * - each case now says, in an `// expect:` comment, which error it is there to
 *   provoke, and the test harness holds it to that;
 * - `declare const nonLiteralString` moved to module scope (inside a function
 *   body it was a syntax error of its own, which the old snapshot recorded);
 * - the jsonAgg case declares `courses` as an array, because that is what
 *   `json_agg` returns. In 2018 it was typed as a single object.
 */
import * as tsql from "../src/index.ts"
import { Class, Course, Semester, Student, StudentClass } from "../test/pg/college/tables.ts"

declare const db: tsql.Db
declare const nonLiteralString: string

async function test() {
  // expect: Column "class.semesterId" must appear in groupBy() or be used in an aggregate function
  const test1 = db
    .select()
    .from(Class)
    .groupBy([Class.courseId])
    .columns([Class.semesterId])

  // expect: Column "myWith.courseId" must appear in groupBy() or be used in an aggregate function
  const test2 = db
    .with(
      "myWith",
      db
        .from(Class)
        .columns([Class.id, Class.courseId, Class.semesterId, Class.professorId])
    )
    .select(sq =>
      sq
        .from(sq.table.myWith)
        .groupBy([sq.table.myWith.id])
        .columns([sq.table.myWith.id, sq.table.myWith.courseId])
    )

  // expect: Table "semester" is not in the FROM clause
  const test3 = db
    .select()
    .from(Class)
    .columns([Class.semesterId, Semester.year])

  // expect: Duplicate output column "semesterId"
  const test4 = db
    .select()
    .from(Class)
    .columns([Class.semesterId, Class.courseId.as("semesterId")])

  // expect: Argument of type 'string' is not assignable to parameter of type 'Operand<number | null>'
  const test5 = db
    .select()
    .from(Student)
    .columns([Student.firstName, Student.lastName])
    .where(Student.majorId.eq("wrong type"))

  // expect: Expected 1 arguments, but got 0
  const test6 = db
    .select()
    .from(Student)
    .columns([Student.firstName, Student.lastName])
    .where(Student.majorId.eq(tsql.param("myTest")))
    .execute()

  // expect: Type 'string' is not assignable to type 'number'
  const test7 = db
    .select()
    .from(Student)
    .columns([Student.firstName, Student.lastName])
    .where(Student.majorId.eq(tsql.param("myTest")))
    .execute({ myTest: "wrong type" })

  // expect: param() needs a string literal
  const test8 = db
    .select()
    .from(Student)
    .columns([Student.firstName, Student.lastName])
    .where(Student.majorId.eq(tsql.param(nonLiteralString)))

  // expect: is not assignable to parameter of type 'Operand<string>'
  const test9 = db
    .select()
    .from(
      Student.leftJoin(
        Class.join(Course, Course.id.eq(Class.courseId)),
        Student.firstName.eq(Course.subjectId)
      )
    )
    .columns([Student.firstName, Student.lastName])

  // expect: 'wrongKey' does not exist in type '{ myTest: number; }'
  const test10 = db
    .select()
    .from(Student)
    .columns([Student.firstName, Student.lastName])
    .where(Student.majorId.eq(tsql.param("myTest")))
    .execute({ wrongKey: 53 })

  // expect: Type 'null' is not assignable to type 'number'
  const test11 = db
    .select()
    .from(Student)
    .columns([Student.firstName, Student.lastName])
    .where(Student.majorId.eq(tsql.param("myTest")))
    .execute({ myTest: null })

  // expect: Duplicate output column "id"
  {
    const test = await db
      .select()
      .from(
        Student.leftJoin(
          Class.join(Course, Course.id.eq(Class.courseId)),
          Student.majorId.eq(Course.subjectId)
        )
      )
      .columns([Class.id, Student["*"]])
      .execute()
  }

  // expect: Duplicate output column "id"
  {
    const test = await db
      .select()
      .from(
        Student.leftJoin(
          Class.join(Course, Course.id.eq(Class.courseId)),
          Student.majorId.eq(Course.subjectId)
        )
      )
      .columns([Class["*"], Student["*"]])
      .execute()
  }

  // expect: Column "class.id" must appear in groupBy() or be used in an aggregate function
  {
    const test = db
      .select()
      .from(Class)
      .groupBy([Class.courseId])
      .columns([Class["*"]])
  }

  // expect: Column "class.id" must appear in groupBy() or be used in an aggregate function
  {
    const test = db
      .select()
      .from(Class)
      .columns([Class.id, tsql.count()])
  }

  // expect: Type 'string' is not assignable to type 'number'
  {
    const results: Array<{
      courses: Array<{
        name: number
      }>
    }> = await db
      .select()
      .from(
        Student.join(StudentClass, Student.id.eq(StudentClass.studentId))
          .join(Class, Class.id.eq(StudentClass.classId))
          .join(Course, Course.id.eq(Class.courseId))
      )
      .groupBy([Student.id, Class.semesterId])
      .columns([
        Student["*"],
        Class.semesterId,
        tsql.sum(Course.creditHours),
        tsql.jsonAgg("courses", [Course["*"]]),
      ])
      .execute()
  }

  // expect: Table "student" is not in the FROM clause
  {
    const test = db
      .select()
      .from(Class)
      .groupBy([Class.id])
      .columns([tsql.jsonAgg("test", [Student.firstName])])
  }

  // expect: Duplicate output column "test"
  {
    const test = db
      .select()
      .from(Class)
      .groupBy([Class.id])
      .columns([Class.courseId.as("test"), tsql.jsonAgg("test", [Class.professorId])])
  }

  // expect: Duplicate key "professorId" in jsonAgg()
  {
    const test = db
      .select()
      .from(Class)
      .groupBy([Class.id])
      .columns([
        Class.courseId,
        tsql.jsonAgg("test", [Class.professorId, Class.courseId.as("professorId")]),
      ])
  }

  // expect: Duplicate key "id" in jsonAgg()
  {
    const test = db
      .select()
      .from(Class.join(StudentClass, StudentClass.classId.eq(Class.id)))
      .groupBy([Class.id])
      .columns([Class.courseId, tsql.jsonAgg("test", [Class["*"], StudentClass["*"]])])
  }

  // expect: Duplicate key "id" in jsonAgg()
  {
    const test = db
      .select()
      .from(Class.join(StudentClass, StudentClass.classId.eq(Class.id)))
      .groupBy([Class.id])
      .columns([Class.courseId, tsql.jsonAgg("test", [Class["*"], StudentClass.id])])
  }

  // expect: Column "class.courseId" must appear in groupBy() or be used in an aggregate function
  {
    const test = db
      .select()
      .from(Class.join(StudentClass, StudentClass.classId.eq(Class.id)))
      .columns([Class.courseId, tsql.jsonAgg("test", [Class["*"]])])
  }

  // expect: Property 'columns' does not exist on type 'BeforeFrom<
  {
    db.select().columns([Class.courseId, tsql.jsonAgg("test", [Class["*"]])])
  }

  // expect: Property 'where' does not exist on type 'BeforeFrom<
  {
    db.select().where(Student.majorId.eq(tsql.param("myTest")))
  }

  // expect: Property 'from' does not exist on type 'AfterFrom<
  {
    db
      .select()
      .from(Class)
      .from(Student)
  }

  // expect: Property 'with' does not exist on type 'AfterFrom<
  {
    db
      .select()
      .from(Class)
      .with()
  }

  // expect: Property 'with' does not exist on type 'BeforeFrom<
  {
    db.select().with()
  }

  // expect: Property 'groupBy' does not exist on type 'AfterColumns<
  {
    db
      .from(Class)
      .columns([Class["*"]])
      .groupBy([Class.id])
  }

  // expect: Property 'groupBy' does not exist on type 'AfterWhere<
  {
    db
      .from(Class)
      .columns([Class["*"]])
      .where(Class.id.isNotNull)
      .groupBy([Class.id])
  }
}
