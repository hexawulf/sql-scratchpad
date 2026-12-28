-- SQL Scratchpad Sample Dataset: sample-campus
-- Plain standard SQL for MariaDB 11.4 (MIT License). All people are invented; rows come from arithmetic, so every load is equal.
CREATE TABLE Departments (
  department_id INTEGER NOT NULL,
  name VARCHAR(60) NOT NULL,
  building VARCHAR(20) NOT NULL,
  PRIMARY KEY (department_id)
);
CREATE TABLE Lecturers (
  lecturer_id INTEGER NOT NULL,
  full_name VARCHAR(80) NOT NULL,
  department_id INTEGER NOT NULL,
  hired_year INTEGER NOT NULL,
  PRIMARY KEY (lecturer_id),
  CONSTRAINT fk_lecturers_department FOREIGN KEY (department_id) REFERENCES Departments (department_id)
);
CREATE TABLE Courses (
  course_id INTEGER NOT NULL,
  title VARCHAR(100) NOT NULL,
  credits INTEGER NOT NULL,
  lecturer_id INTEGER NOT NULL,
  prerequisite_id INTEGER NULL,
  PRIMARY KEY (course_id),
  CONSTRAINT fk_courses_lecturer FOREIGN KEY (lecturer_id) REFERENCES Lecturers (lecturer_id),
  CONSTRAINT fk_courses_prerequisite FOREIGN KEY (prerequisite_id) REFERENCES Courses (course_id)
);
CREATE TABLE Students (
  student_id INTEGER NOT NULL,
  first_name VARCHAR(40) NOT NULL,
  last_name VARCHAR(40) NOT NULL,
  started_year INTEGER NOT NULL,
  department_id INTEGER NOT NULL,
  PRIMARY KEY (student_id),
  CONSTRAINT fk_students_department FOREIGN KEY (department_id) REFERENCES Departments (department_id)
);
CREATE TABLE Enrolments (
  student_id INTEGER NOT NULL,
  course_id INTEGER NOT NULL,
  term VARCHAR(6) NOT NULL,
  score INTEGER NULL,
  PRIMARY KEY (student_id, course_id),
  CONSTRAINT fk_enrolments_student FOREIGN KEY (student_id) REFERENCES Students (student_id),
  CONSTRAINT fk_enrolments_course FOREIGN KEY (course_id) REFERENCES Courses (course_id),
  CONSTRAINT chk_enrolments_score CHECK (score BETWEEN 0 AND 100)
);
INSERT INTO Departments VALUES (1,'Computer Science','North'),(2,'Mathematics','North'),(3,'Economics','West'),(4,'Biology','South'),(5,'History','East');
INSERT INTO Lecturers VALUES (1,'Ada Brandt',1,2009),(2,'Tomasz Nowak',1,2015),(3,'Ines Carvalho',1,2021),(4,'Per Lindahl',2,2004),(5,'Yuki Tanabe',2,2018),(6,'Grace Oduya',3,2012),(7,'Henrik Voss',3,2019),(8,'Leila Haddad',4,2010),(9,'Marco Rinaldi',4,2022),(10,'Sofie Jensen',5,2007),(11,'Daniel Weiss',5,2016),(12,'Anna Kovacs',1,2023);
INSERT INTO Courses VALUES (1,'Introduction to Programming',6,1,NULL),(2,'Data Structures',6,2,1),(3,'Database Systems',6,1,2),(4,'Query Optimization',5,1,3),(5,'Operating Systems',6,2,2),(7,'Software Engineering',5,3,2),(8,'Calculus',6,4,NULL),(9,'Linear Algebra',6,4,NULL),(10,'Statistics',5,5,8),(6,'Machine Learning',5,3,10),(11,'Discrete Mathematics',5,5,NULL),(12,'Microeconomics',5,6,NULL),(13,'Macroeconomics',5,6,12),(14,'Econometrics',6,7,10),(15,'Cell Biology',6,8,NULL),(16,'Genetics',5,8,15),(17,'Bioinformatics',5,9,3),(18,'Ancient History',5,10,NULL),(19,'Modern Europe',5,11,NULL),(20,'History of Science',4,10,NULL);
CREATE TEMPORARY TABLE Digits (d INTEGER NOT NULL);
INSERT INTO Digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
CREATE TEMPORARY TABLE FirstNames (n INTEGER NOT NULL, name VARCHAR(40) NOT NULL);
INSERT INTO FirstNames VALUES (0,'Amira'),(1,'Ben'),(2,'Chloe'),(3,'David'),(4,'Elif'),(5,'Felix'),(6,'Greta'),(7,'Hassan'),(8,'Ida'),(9,'Jonas'),(10,'Karin'),(11,'Luca'),(12,'Mia'),(13,'Noah'),(14,'Olga'),(15,'Pavel'),(16,'Rosa'),(17,'Samuel'),(18,'Tara'),(19,'Viktor');
CREATE TEMPORARY TABLE LastNames (n INTEGER NOT NULL, name VARCHAR(40) NOT NULL);
INSERT INTO LastNames VALUES (0,'Andersen'),(1,'Bauer'),(2,'Costa'),(3,'Dubois'),(4,'Eriksen'),(5,'Fischer'),(6,'Garcia'),(7,'Hoffmann'),(8,'Ivanova'),(9,'Jansen'),(10,'Kaya'),(11,'Larsen'),(12,'Moreau'),(13,'Novak'),(14,'Okafor'),(15,'Petrov'),(16,'Quinn'),(17,'Rossi'),(18,'Schmidt'),(19,'Tanaka'),(20,'Usman'),(21,'Vogel'),(22,'Weber');
INSERT INTO Students
SELECT x.n + 1, f.name, l.name, 2021 + MOD(x.n, 5), 1 + MOD(x.n * 7 + FLOOR(x.n / 9), 5)
FROM (SELECT a.d + 10 * b.d + 100 * c.d AS n FROM Digits a, Digits b, Digits c) x
JOIN FirstNames f ON f.n = MOD(x.n, 20)
JOIN LastNames l ON l.n = MOD(x.n * 3 + 1, 23);
-- Advanced courses (4, 14, 17, 20) have fewer students. Harder courses have lower scores. The running term has no scores yet.
INSERT INTO Enrolments
SELECT y.student_id, y.course_id, CONCAT(y.started_year + MOD(y.k, 2), CASE WHEN MOD(y.student_id + y.k, 2) = 0 THEN 'S' ELSE 'W' END),
  CASE WHEN y.started_year + MOD(y.k, 2) >= 2026 THEN NULL
       ELSE 28 + MOD(y.course_id * 11, 27) + MOD(y.student_id * 13 + y.k * 29 + y.course_id * y.course_id, 46) END
FROM (SELECT s.student_id, s.started_year, k.d AS k, 1 + MOD(s.student_id * 3 + k.d * 7, 20) AS course_id
      FROM Students s JOIN Digits k ON k.d < 3 + MOD(s.student_id, 3)) y
WHERE y.course_id NOT IN (4, 14, 17, 20) OR MOD(y.student_id, 3) = 1;
DROP TEMPORARY TABLE Digits;
DROP TEMPORARY TABLE FirstNames;
DROP TEMPORARY TABLE LastNames;
